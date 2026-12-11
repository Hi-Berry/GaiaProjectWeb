import { boardSetupFromGame, type SavedBoardSetup } from '@shared/replay';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { FACTIONS, getFederationEntries, type GaiaGameState, type PlayerState } from '@shared/gameConfig';
import { MISSION_ARCHITECT, missionArchitectWinner } from '@shared/missionArchitect';
import { MINIMALIST, minimalistWinners } from '@shared/turnCount';
import { log } from './index';
import { recordDecisionFeatures } from './ai/valueData';

export type HumanActionJournalEntry = {
  id: string;
  timestamp: number;
  gameId: string;
  round: number;
  phase: string;
  playerId: string;
  playerName: string;
  faction?: string | null;
  action: string;
  details?: string;
  tileId?: string;
  scoreBefore?: number;
  scoreAfter?: number;
  playerBefore?: ReturnType<typeof summarizePlayer>;
  playerAfter?: ReturnType<typeof summarizePlayer>;
  candidates?: Array<{ type: string; tileId?: string; trackId?: string; target?: string; actionId?: string; shipTileId?: string; actionIndex?: number }>; // [per-candidate 학습] 결정시점 가능 후보들
  // [2026-07-29 우주선 학습] 사람이 실제 고른 우주선/액션 인덱스. 후보엔 shipTileId·actionIndex를 캡처하면서
  // 선택 엔트리엔 tileId(=어느 우주선)만 남겨 ship 결정의 ~89%가 라벨 불가였음(같은 배 안 actionIndex 구분 불가).
  actionIndex?: number;
  shipTileId?: string;
};

/**
 * 전체 게임 로그(사람+봇 모든 액션, 전 라운드). `game.gameLog`는 라이브 브로드캐스트 페이로드라
 * 100줄로 캡되어 엔드게임만 남는다 → 봇의 초·중반 액션이 유실된다. 분석(사람 vs 봇 라운드별 대조)을
 * 위해 사람이 낀 게임에 한해 여기 모듈 레벨 저장소에 캡 없이 모아두고, export 때만 꺼내 쓴다.
 * (게임 객체에 붙이지 않으므로 브로드캐스트/UI에는 0 영향.)
 */
export type FullGameLogEntry = {
  timestamp: number;
  round: number;
  phase: string;
  playerId: string;
  playerName: string;
  isBot: boolean;
  action: string;
  details?: string;
  tileId?: string;
  fedHexes?: string[]; // 연방 형성/보상 시 선택 칸(위성+건물) — 보드 재구성용
  /** [2026-09-23] 롤백으로 취소된 행동. 이 로그는 append-only라 되돌린 행동도 그대로 남아 있었고,
   *  롤백 1회 이상인 게임에서 주요 행동이 실제보다 6~11개 많게 집계됐다(305판 중 260판이 롤백 경험).
   *  사후 분석(봇 갭 측정·통계)은 이 플래그가 붙은 항목을 제외해야 한다. */
  rolledBack?: boolean;
  /** [2026-11-12] 파워 받기 응답: 창이 뜬 뒤 응답까지 걸린 시간과 그 파워를 준 사람.
   *  동시에 여러 명이 창을 받으면 각자 뜬 시점부터 따로 센다(사용 시간 합이 실제 게임 시간보다 길 수 있다). */
  powerWaitMs?: number;
  powerWaitSource?: string;
};

const fullGameLogs = new Map<string, FullGameLogEntry[]>();
const FULL_LOG_CAP = 4000; // 비정상 성장(버려진 게임 등) 방지용 상한. 6R 4인플은 보통 600~1000.

/**
 * [사용자 2026-11-18 "하이 발타크 30분 넘게 쓴 게 맞나"] 사용 시간 계산용 '시간 표시' — 화면 로그에 남지 않는 클릭.
 *  - turn_end: 턴 종료 클릭. 없으면 '행동 뒤 턴 종료를 누르기까지'가 다음 사람 몫으로 넘어갔다.
 *  - bid: 종족 비딩 입찰·패스. 없으면 경매 전체 시간이 낙찰자 한 명에게 붙었다(ex. 하이 3분 36초).
 * 풀 로그(fullGameLog)는 행동 수를 세는 분석 스크립트가 많아 섞지 않고 따로 둔다.
 *  - pause_start / pause_end: [사용자 2026-11-19 "롤백 요청하면 시간이 아무도 안 올라가야"] 롤백 투표 동안은 아무에게도
 *    시간을 붙이지 않는다. pause_start의 playerId는 요청 순간 행동할 차례였던 사람(그때까지가 그 사람 몫), 없으면 ''.
 */
export type TimeMark = { timestamp: number; playerId: string; kind: 'turn_end' | 'bid' | 'pause_start' | 'pause_end' };
const timeMarks = new Map<string, TimeMark[]>();

export function noteTimeMark(game: GaiaGameState & { id?: string; botPlayerIds?: string[]; simulation?: boolean }, playerId: string, kind: TimeMark['kind']): void {
  const isPause = kind === 'pause_start' || kind === 'pause_end';
  if (game.simulation || !game.id) return;
  if (!game.players?.[playerId] && !(isPause && playerId === '')) return;
  const botIds = game.botPlayerIds ?? [];
  if (!Object.keys(game.players).some((id) => !botIds.includes(id))) return; // 전원 봇 제외(풀 로그와 같은 기준)
  let arr = timeMarks.get(game.id);
  if (!arr) { arr = []; timeMarks.set(game.id, arr); }
  if (arr.length >= FULL_LOG_CAP && !isPause) return; // 멈춤 표시는 짝이 깨지면 시계가 영영 멈추므로 상한 예외
  arr.push({ timestamp: Date.now(), playerId, kind });
}

type HumanGamePayload = {
  version: 1;
  gameId: string;
  createdAt?: number;
  completedAt: string;
  roundNumber: number;
  players: Record<string, ReturnType<typeof summarizePlayer> & { rank: number }>;
  turnOrder: string[];
  gameLog: NonNullable<GaiaGameState['gameLog']>;
  actionJournal: HumanActionJournalEntry[];
  fullGameLog: FullGameLogEntry[];
  /** [2026-11-18] 사용 시간 계산용 턴 종료·비딩 클릭 시각(화면 로그엔 없음) */
  timeMarks?: TimeMark[];
  // [2026-06-28] 봇/사람 구분 명시. actionJournal은 사람 전용이라 분석엔 충분했지만, self-play 오염 가드와
  // fullGameLog의 isBot 라벨 신뢰를 위해 저장파일에 botPlayerIds를 박는다(런타임엔 있는데 export 누락이던 것).
  botPlayerIds: string[];
  // [2026-06-18] 최종 보드맵. 모방학습 맵-피처의 전제조건: 불투명 journal tileId('internal-N')를
  // 타일 메타(type/sector/위치/인접)로 해석 + 저널 재생으로 결정시점 보드 복원을 가능케 한다.
  // 봇 self-play 로그(final_state)는 이미 map을 저장하는데 human export만 누락이던 비대칭 수정.
  // export 페이로드 전용(게임객체/브로드캐스트/UI 무영향).
  map: GaiaGameState['map'];
  /** [2026-08-13] 이 게임이 도는 동안 서버가 내보낸 양(바이트) + 그때의 방 구성.
   *  대역폭 개선(압축·델타 등) 전후를 저장 로그만으로 비교하기 위한 값 — [NET-USAGE] 로그는
   *  서버 컨테이너에만 남아 Render에선 재시작 시 사라지고 받아갈 수도 없었다.
   *  프로세스 전체 누적의 구간 차이라 concurrentGames>1이면 다른 게임 트래픽이 섞인다. */
  netUsage?: { outBytes: number; seats: number; bots: number; spectators: number; receivers: number; concurrentGames: number };
  /** [사용자 2026-08-14] 되돌리기(롤백) 집계. total=전체, admin=GM 되감기, byPlayer=좌석별.
   *  필드 자체가 없으면 구버전 서버에서 저장된 게임이고, total:0이면 실제로 한 번도 안 한 것. */
  rollbacks?: { total: number; admin: number; byPlayer: Record<string, { name: string; count: number }> };
  /** [리플레이 2026-08-13] 연방 재생에 필요한 두 가지 — 저장 맵에 없던 값이라 지금까지 연방 경계선을 그릴 수 없었다.
   *  satellites: 칸 id → 위성을 놓은 플레이어들 (서버는 타일이 아니라 game.satellites에 따로 들고 있다)
   *  playerFederationHexes: 플레이어 → 연방에 편입된 칸 목록 (최종 상태)
   *  시점별 변화는 gameLog의 Federation Reward 항목에 실린 fedHexes로 따라간다. */
  satellites?: Record<string, string | string[]>;
  playerFederationHexes?: Record<string, string[]>;
  /** [사용자 2026-11-12] 친선전(기록 사이트 미제출) 여부 — 통계 사이트가 이 판을 뺀다. 이전 판엔 없음. */
  friendlyMatch?: boolean;
  /** [사용자 2026-11-06] 리플레이용 보드 설정(라운드·최종 미션, 기술 타일 배치, 고급 기술, 경제 변형, 부스터).
   *  없던 시절 기록은 로그로 추정한다(shared/replay.ts inferBoardSetup). */
  boardSetup?: SavedBoardSetup;
};

/** 만들 때의 일반 기술 타일 배치 — 4장을 다 가져가면 게임 객체에선 종류를 알 수 없게 되므로 따로 기억 */
const initialTechBoards = new Map<string, Pick<SavedBoardSetup, 'techByTrack' | 'techPool'>>();
export function rememberInitialBoard(game: GaiaGameState & { id?: string }): void {
  if (!game.id) return;
  const s = boardSetupFromGame(game);
  initialTechBoards.set(game.id, { techByTrack: s.techByTrack, techPool: s.techPool });
}
function boardSetupOf(game: GaiaGameState & { id?: string }, consume = false): SavedBoardSetup | undefined {
  const initial = game.id ? initialTechBoards.get(game.id) : undefined;
  if (consume && game.id) initialTechBoards.delete(game.id);
  try { return boardSetupFromGame(game, initial); } catch { return undefined; }
}

function summarizePlayer(player?: PlayerState | null) {
  if (!player) return null;
  return {
    name: player.name,
    faction: player.faction,
    score: player.score ?? 0,
    resources: {
      credits: player.credits ?? 0,
      ore: player.ore ?? 0,
      knowledge: player.knowledge ?? 0,
      qic: player.qic ?? 0,
      power1: player.power1 ?? 0,
      power2: player.power2 ?? 0,
      power3: player.power3 ?? 0,
    },
    research: { ...(player.research ?? {}) },
    techTiles: [...(player.techTiles ?? [])],
    federations: player.federations ?? [],
    bonusTile: player.bonusTile,
    // 점수 내역(카테고리별 VP) — 봇 vs 사람 약점 분석에 필수
    scoreBreakdown: player.scoreBreakdown ?? null,
    // [실게임 좌석 A/B 2026-09-18] 봇 좌석의 실험 그룹(server/ai/liveExperiment.ts) — liveAbReport.mjs가 집계
    liveVariant: (player as any).liveVariant ?? null,
    // [2026-10-23] 새 AI 좌석의 실전 결정 통계(botHandler) — 느린 서버에서 탐색이 얼마나 됐는지 확인용
    ai2Stats: (player as any).ai2Stats ?? null,
  };
}

export function recordHumanActionFromLog(game: GaiaGameState & {
  id?: string;
  botPlayerIds?: string[];
  turnStartState?: Record<string, any>;
  humanActionJournal?: HumanActionJournalEntry[];
  simulation?: boolean;
}, playerId: string, action: string, details?: string, tileId?: string, meta?: { actionIndex?: number; shipTileId?: string }) {
  if (game.simulation) return;
  if (!game.id) return;
  if (game.botPlayerIds?.includes(playerId)) return;
  if (!['main', 'startingMines', 'bonusSelection', 'factionBidding'].includes(String(game.currentPhase))) return;

  const player = game.players[playerId];
  if (!player) return;
  if (!game.humanActionJournal) game.humanActionJournal = [];

  const startPlayer = game.turnStartState?.[playerId]?.playerState as PlayerState | undefined;
  game.humanActionJournal.push({
    id: `${game.id}-${Date.now()}-${game.humanActionJournal.length}`,
    timestamp: Date.now(),
    gameId: game.id,
    round: game.roundNumber ?? 0,
    phase: String(game.currentPhase),
    playerId,
    playerName: player.name,
    faction: player.faction,
    action,
    details,
    tileId,
    actionIndex: meta?.actionIndex,
    shipTileId: meta?.shipTileId,
    scoreBefore: startPlayer?.score,
    scoreAfter: player.score,
    playerBefore: summarizePlayer(startPlayer),
    playerAfter: summarizePlayer(player),
    candidates: (game.turnStartState?.[playerId] as any)?.humanCandidates, // [per-candidate 학습] 결정시점 가능 후보들
  } as HumanActionJournalEntry);

  // 가치망 학습 데이터: 사람(강한 플레이어)의 결정 시점 상태 + 선택한 수(모방학습용)도 수집
  // (VALUE_NET_COLLECT=1일 때만). 봇 데이터(botHandler)와 합쳐 강한 플레이를 학습.
  recordDecisionFeatures(game as any, playerId, action);
}

/**
 * 사람+봇 모든 액션을 전 라운드 캡 없이 기록(사람이 낀 게임 한정). `recordHumanActionFromLog`와 달리
 * 봇 액션도 남긴다 → export 시 봇의 라운드별 행동을 사람과 같은 보드에서 대조할 수 있다.
 * self-play / head2head(전원 봇)는 기록하지 않는다.
 */
export function recordFullGameLog(game: GaiaGameState & {
  id?: string;
  botPlayerIds?: string[];
  simulation?: boolean;
}, playerId: string, action: string, details?: string, tileId?: string, fedHexes?: string[]) {
  if (game.simulation) return;
  if (!game.id) return;
  const botIds = game.botPlayerIds ?? [];
  const playerIds = Object.keys(game.players ?? {});
  const hasRealHuman = playerIds.some(id => !botIds.includes(id));
  if (!hasRealHuman) return; // 전원 봇(self-play/h2h) 제외
  const player = game.players[playerId];
  if (!player) return;

  let arr = fullGameLogs.get(game.id);
  if (!arr) { arr = []; fullGameLogs.set(game.id, arr); }
  if (arr.length >= FULL_LOG_CAP) return;
  arr.push({
    timestamp: Date.now(),
    round: game.roundNumber ?? 0,
    phase: String(game.currentPhase ?? ''),
    playerId,
    playerName: player.name,
    isBot: botIds.includes(playerId),
    action,
    details,
    tileId,
    ...(fedHexes && fedHexes.length ? { fedHexes } : {}), // [2026-09-08] 연방 칸 — 연방 시점 보드 재구성(연방 갭 분석)용
  });
}

/** [롤백 표시 2026-09-23] sinceTimestamp 이후에 기록된 풀 로그 항목을 '되돌린 행동'으로 표시한다.
 *  롤백은 턴 시작 지점으로 되감으므로 그 시점 이후의 기록은 전부 무효다. 지우지 않고 표시만 해
 *  '무엇이 취소됐는지'까지 사후에 복원할 수 있게 둔다. */
export function markFullGameLogRolledBack(gameId: string | undefined, sinceTimestamp: number): Array<{ rolledBack?: boolean }> {
  if (!gameId) return [];
  const arr = fullGameLogs.get(gameId);
  if (!arr) return [];
  // [사용자 2026-11-27 롤백 취소] 이번에 새로 표시한 줄만 돌려준다 — 롤백을 취소하면 이 줄들만 표시를 되돌린다
  const marked: Array<{ rolledBack?: boolean }> = [];
  for (const e of arr) if ((e.timestamp ?? 0) >= sinceTimestamp && !e.rolledBack) { e.rolledBack = true; marked.push(e); }
  return marked;
}

/** [사용자 2026-11-28 진행 중 게임 저장·복원] 서버 재시작 뒤에도 종료 기록(풀 로그·사용 시간·처음 기술 타일 배치)이 이어지게
 *  게임 밖에 둔 기록을 스냅샷으로 꺼내고 되돌려 넣는다. */
export type LoggerSnapshot = { full?: FullGameLogEntry[]; marks?: TimeMark[]; board?: Pick<SavedBoardSetup, 'techByTrack' | 'techPool'> };
export function exportLoggerState(gameId: string): LoggerSnapshot {
  return { full: fullGameLogs.get(gameId), marks: timeMarks.get(gameId), board: initialTechBoards.get(gameId) };
}
export function importLoggerState(gameId: string, s: LoggerSnapshot | undefined, downtime?: { from: number; to: number }): void {
  if (!s) return;
  if (s.full) fullGameLogs.set(gameId, s.full);
  if (s.marks) timeMarks.set(gameId, s.marks);
  // 마지막 저장 ~ 되살린 순간(서버가 꺼져 있던 시간)은 누구의 사용 시간도 아니다 — 롤백 투표와 같은 멈춤 표시로 뺀다
  if (downtime && downtime.to > downtime.from) {
    const arr = timeMarks.get(gameId) ?? [];
    arr.push({ timestamp: downtime.from, playerId: '', kind: 'pause_start' }, { timestamp: downtime.to, playerId: '', kind: 'pause_end' });
    timeMarks.set(gameId, arr);
  }
  if (s.board) initialTechBoards.set(gameId, s.board);
}

/** export 시점에 풀 로그를 꺼내고 메모리에서 비운다(게임당 1회). */
function takeFullGameLog(gameId?: string): FullGameLogEntry[] {
  if (!gameId) return [];
  const arr = fullGameLogs.get(gameId) ?? [];
  fullGameLogs.delete(gameId);
  return arr;
}

function takeTimeMarks(gameId?: string): TimeMark[] {
  if (!gameId) return [];
  const arr = timeMarks.get(gameId) ?? [];
  timeMarks.delete(gameId);
  return arr;
}

/**
 * [2026-11-12 사용자: 종료 화면에 '이번 게임 사용한 시간'] 사람별 사용 시간(ms).
 * 기록 사이의 시간을 '다음 기록을 남긴 사람'에게 붙인다 — 내 차례 생각 시간 + 파워 받기 같은 응답 대기 시간.
 * 되돌린 기록도 실제로 쓴 시간이라 포함한다. 풀 로그(파워 받기 응답까지 따로 남음)가 있으면 그걸, 서버 재시작으로
 * 잃었으면 화면 로그로 센다. 첫 기록은 게임 시작(startedAt)부터 잰다.
 * [2026-11-18] 턴 종료 클릭·비딩 입찰/패스(timeMarks)도 '그 사람이 남긴 기록'으로 같이 끼워 경계로 쓴다.
 */
export function computePlayerTimeMs(game: GaiaGameState & { id?: string }, startedAt: number, marksOverride?: TimeMark[]): Record<string, number> {
  return accumulatePlayerTime(game, startedAt, marksOverride).out;
}

function accumulatePlayerTime(game: GaiaGameState & { id?: string }, startedAt: number, marksOverride?: TimeMark[]): { out: Record<string, number>; lastTs: number; paused: boolean } {
  const full = game.id ? fullGameLogs.get(game.id) : undefined;
  const marks = marksOverride ?? (game.id ? timeMarks.get(game.id) : undefined) ?? [];
  const src: { timestamp?: number; playerId?: string; kind?: TimeMark['kind'] }[] = [...(full && full.length ? full : (game.gameLog ?? [])), ...marks];
  // 같은 시각이면 pause_start를 먼저 — 롤백 요청과 같은 ms에 남은 'Rollback' 로그가 직전 공백을 가져가지 않게.
  const rows = src.filter((e) => typeof e.timestamp === 'number')
    .sort((a, b) => (a.timestamp! - b.timestamp!) || ((a.kind === 'pause_start' ? 0 : 1) - (b.kind === 'pause_start' ? 0 : 1)));
  const out: Record<string, number> = {};
  for (const pid of Object.keys(game.players ?? {})) out[pid] = 0;
  let prev = startedAt || rows[0]?.timestamp || 0;
  let paused = false;
  for (const e of rows as (typeof rows[number] & Pick<FullGameLogEntry, 'powerWaitMs' | 'powerWaitSource'>)[]) {
    // 롤백 투표 중(pause_start ~ pause_end)에 흐른 시간은 아무에게도 붙이지 않는다.
    if (paused) {
      prev = Math.max(prev, e.timestamp!);
      if (e.kind === 'pause_end') paused = false;
      /* [버그수정 2026-11-27 bluef9el] 짝 없는 멈춤 방어 — 투표가 pause_end 없이 사라지면(투표 중 리셋이 투표째 지움)
         게임 끝까지 아무 시계도 안 갔다. 투표 중엔 게임이 얼어 있으니 턴 종료·입찰 표시나 사람의 메인 기록이 나오면
         투표는 이미 끝난 것 — 거기서 멈춤을 푼다(그 기록까지의 공백은 투표 시간으로 보고 아무에게도 안 붙임).
         파워 받기 응답·롤백 안내 줄은 투표 중에도 생길 수 있어 신호로 안 쓴다. */
      else if (e.kind === 'turn_end' || e.kind === 'bid'
        || (!e.kind && e.playerId && typeof e.powerWaitMs !== 'number'
          && (e as any).action !== 'Rollback' && (e as any).action !== 'Received Power')) paused = false;
      continue;
    }
    if (e.kind === 'pause_end') { prev = Math.max(prev, e.timestamp!); continue; } // 짝 없는 종료(운영진 즉시 롤백 등) — 공백은 다음 기록 몫 그대로
    if (e.kind === 'pause_start') {
      const gap = e.timestamp! - prev;
      prev = Math.max(prev, e.timestamp!);
      if (gap > 0 && e.playerId && e.playerId in out) out[e.playerId] += gap;
      paused = true;
      continue;
    }
    if (typeof e.powerWaitMs === 'number') {
      /* [사용자 2026-11-12] 파워 받기 창은 받은 사람마다 '창이 뜬 시점부터 응답까지'를 따로 센다.
         창이 뜨기 전 공백(건설 뒤 턴 종료를 누르기까지)은 파워를 준 사람 몫. */
      const shown = e.timestamp! - e.powerWaitMs;
      if (shown > prev && e.powerWaitSource && e.powerWaitSource in out) out[e.powerWaitSource] += shown - prev;
      if (e.playerId && e.playerId in out) out[e.playerId] += e.powerWaitMs;
      prev = Math.max(prev, e.timestamp!);
      continue;
    }
    const gap = e.timestamp! - prev;
    prev = Math.max(prev, e.timestamp!);
    if (gap > 0 && e.playerId && e.playerId in out) out[e.playerId] += gap;
  }
  return { out, lastTs: prev, paused };
}

/**
 * [사용자 2026-11-18 "운영진(하이) 편의기능 창에 아이디 옆 실시간 시간"] 진행 중 사용 시간.
 * 마지막 기록까지는 종료 화면과 같은 계산, 그 뒤 지금까지는 '지금 행동해야 하는 사람'(active)에게 붙인다.
 * 파워 받기 창이 떠 있으면 창을 받은 사람마다 창이 뜬 때부터 센다(종료 화면 계산과 같은 규칙).
 */
export function computeLivePlayerTime(
  game: GaiaGameState & { id?: string },
  startedAt: number,
  actorId: string | null,
  now = Date.now(),
): { times: Record<string, number>; active: string[]; paused?: boolean } {
  const { out, lastTs, paused } = accumulatePlayerTime(game, startedAt);
  // [사용자 2026-11-19] 롤백 투표 중엔 아무 시계도 안 올라간다.
  if (paused || (game as any).pendingRollback) return { times: out, active: [], paused: true };
  const offers = (game.pendingPowerOffers ?? []).filter((o) => !o.responded && o.targetPlayerId in out);
  if (offers.length) {
    const active = Array.from(new Set(offers.map((o) => o.targetPlayerId)));
    for (const t of active) {
      const shownAt = Math.min(...offers.filter((o) => o.targetPlayerId === t).map((o) => o.shownAt ?? lastTs));
      out[t] += Math.max(0, now - Math.max(lastTs, shownAt));
    }
    return { times: out, active };
  }
  if (actorId && actorId in out && lastTs > 0) {
    out[actorId] += Math.max(0, now - lastTs);
    return { times: out, active: [actorId] };
  }
  return { times: out, active: [] };
}

/** [2026-11-12] 방금 남긴 파워 받기 응답 기록에 '창이 뜬 뒤 걸린 시간'을 붙인다(종료 화면 사용 시간용). */
export function notePowerWait(game: GaiaGameState & { id?: string }, targetPlayerId: string, sourcePlayerId: string, shownAt?: number): void {
  if (typeof shownAt !== 'number' || !game.id) return;
  const arr = fullGameLogs.get(game.id);
  if (!arr) return;
  for (let i = arr.length - 1; i >= 0; i--) {
    const e = arr[i];
    if (e.playerId !== targetPlayerId) continue;
    if (/Power/.test(e.action) && e.powerWaitMs === undefined) {
      e.powerWaitMs = Math.max(0, e.timestamp - shownAt);
      e.powerWaitSource = sourcePlayerId;
    }
    return;
  }
}

/** 진행 중 스냅샷용: fullGameLog를 비우지 않고 복사만(반복 다운로드 가능). */
function peekFullGameLog(gameId?: string): FullGameLogEntry[] {
  if (!gameId) return [];
  return [...(fullGameLogs.get(gameId) ?? [])];
}

function buildPayload(game: GaiaGameState & {
  id?: string;
  createdAt?: number;
  humanActionJournal?: HumanActionJournalEntry[];
  botPlayerIds?: string[];
}): HumanGamePayload {
  const rankedIds = Object.keys(game.players).sort((a, b) => (game.players[b].score ?? 0) - (game.players[a].score ?? 0));
  const players: HumanGamePayload['players'] = {};
  rankedIds.forEach((playerId, index) => {
    players[playerId] = {
      ...(summarizePlayer(game.players[playerId])!),
      rank: index + 1,
    };
  });

  return {
    version: 1,
    gameId: game.id ?? 'unknown',
    createdAt: game.createdAt,
    completedAt: new Date().toISOString(),
    roundNumber: game.roundNumber ?? 0,
    players,
    turnOrder: [...(game.turnOrder ?? [])],
    // [롤백 표시 2026-09-23] 화면용 표시 엔트리는 저장에서 제외 — 뱃지·통계·리플레이 등 기존 소비자가
    //   '하지 않은 행동'을 세지 않도록 저장 파일은 종전과 동일하게 유지한다(취소 이력은 fullGameLog의 rolledBack으로 남는다).
    gameLog: (game.gameLog ?? []).filter(e => !(e as { rolledBack?: boolean }).rolledBack),
    actionJournal: game.humanActionJournal ?? [],
    fullGameLog: takeFullGameLog(game.id),
    timeMarks: takeTimeMarks(game.id),
    boardSetup: boardSetupOf(game, true),
    botPlayerIds: [...(game.botPlayerIds ?? [])],
    map: game.map ?? [],
    netUsage: (game as { __netUsage?: HumanGamePayload['netUsage'] }).__netUsage,
    rollbacks: (game as { __rollbacks?: HumanGamePayload['rollbacks'] }).__rollbacks,
    satellites: (game as { satellites?: HumanGamePayload['satellites'] }).satellites,
    playerFederationHexes: (game as { playerFederationHexes?: HumanGamePayload['playerFederationHexes'] }).playerFederationHexes,
    ...((game as { friendlyMatch?: boolean }).friendlyMatch ? { friendlyMatch: true } : {}),
  };
}

/**
 * 진행 중(미완료) 게임의 분석용 스냅샷을 최종 저장과 동일한 포맷으로 생성 — 비파괴(fullGameLog peek).
 * 관전자/호스트가 게임 끝나기 전에 다운로드해 버그 분석에 쓰기 위함. buildPayload와 동일 필드 + inProgress 표식.
 */
export function buildLiveSnapshot(game: GaiaGameState & {
  id?: string;
  createdAt?: number;
  humanActionJournal?: HumanActionJournalEntry[];
  botPlayerIds?: string[];
}): HumanGamePayload & { inProgress: true; snapshotAt: string } {
  const rankedIds = Object.keys(game.players).sort((a, b) => (game.players[b].score ?? 0) - (game.players[a].score ?? 0));
  const players: HumanGamePayload['players'] = {};
  rankedIds.forEach((playerId, index) => {
    players[playerId] = { ...(summarizePlayer(game.players[playerId])!), rank: index + 1 };
  });
  const now = new Date().toISOString();
  return {
    version: 1,
    gameId: game.id ?? 'unknown',
    createdAt: game.createdAt,
    completedAt: now, // 진행 중 스냅샷 시각(파일명/정렬용) — 실제 종료 아님(inProgress로 구분)
    roundNumber: game.roundNumber ?? 0,
    players,
    turnOrder: [...(game.turnOrder ?? [])],
    // [롤백 표시 2026-09-23] 화면용 표시 엔트리는 저장에서 제외 — 뱃지·통계·리플레이 등 기존 소비자가
    //   '하지 않은 행동'을 세지 않도록 저장 파일은 종전과 동일하게 유지한다(취소 이력은 fullGameLog의 rolledBack으로 남는다).
    gameLog: (game.gameLog ?? []).filter(e => !(e as { rolledBack?: boolean }).rolledBack),
    actionJournal: game.humanActionJournal ?? [],
    fullGameLog: peekFullGameLog(game.id),
    timeMarks: [...(game.id ? timeMarks.get(game.id) ?? [] : [])],
    boardSetup: boardSetupOf(game),
    botPlayerIds: [...(game.botPlayerIds ?? [])],
    map: game.map ?? [],
    netUsage: (game as { __netUsage?: HumanGamePayload['netUsage'] }).__netUsage,
    rollbacks: (game as { __rollbacks?: HumanGamePayload['rollbacks'] }).__rollbacks,
    satellites: (game as { satellites?: HumanGamePayload['satellites'] }).satellites,
    playerFederationHexes: (game as { playerFederationHexes?: HumanGamePayload['playerFederationHexes'] }).playerFederationHexes,
    ...((game as { friendlyMatch?: boolean }).friendlyMatch ? { friendlyMatch: true } : {}),
    inProgress: true,
    snapshotAt: now,
  };
}

function writeLocalPayload(payload: HumanGamePayload) {
  const dir = path.join(process.cwd(), 'data', 'human-games');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${payload.completedAt.slice(0, 10)}_${payload.gameId}.json`);
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2));
  log(`Human game dataset saved locally: ${filePath}`, 'system', payload.gameId);
}

/** Render env에 /rest/v1 이 붙은 URL이 들어가면 PGRST125(Invalid path)가 납니다. */
export function normalizeSupabaseProjectUrl(raw: string): string {
  let base = raw.trim().replace(/\/+$/, '');
  base = base.replace(/\/rest\/v1\/?$/i, '');
  base = base.replace(/\/auth\/v1\/?$/i, '');
  if (!/^https?:\/\//i.test(base)) {
    throw new Error(`SUPABASE_URL must start with https:// (got: ${raw.slice(0, 40)}...)`);
  }
  return base;
}

/** human_game_sessions 한 줄에서 게임 기록 꺼내기 — 압축본(payload_gz: gzip→base64)이 있으면 그것, 없으면 예전 jsonb payload. */
export function decodeHumanSessionRow(row: { payload?: unknown; payload_gz?: string | null } | undefined | null): unknown | null {
  if (!row) return null;
  if (typeof row.payload_gz === 'string' && row.payload_gz) {
    return JSON.parse(zlib.gunzipSync(Buffer.from(row.payload_gz, 'base64')).toString('utf8'));
  }
  return row.payload ?? null;
}

/** public.human_game_sessions 처럼 넣으면 REST 경로가 깨집니다. */
export function normalizeSupabaseTableName(raw: string): string {
  const name = raw.trim().replace(/^public\./i, '').replace(/^\//, '').replace(/\/$/, '');
  if (!name || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
    throw new Error(`Invalid HUMAN_LOG_SUPABASE_TABLE: ${raw}`);
  }
  return name;
}

function buildHumanSessionsRestUrl(projectUrl: string, tableName: string): string {
  const base = normalizeSupabaseProjectUrl(projectUrl);
  const table = normalizeSupabaseTableName(tableName);
  return `${base}/rest/v1/${table}?on_conflict=game_id`;
}

export async function uploadToSupabase(payload: HumanGamePayload) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const tableName = process.env.HUMAN_LOG_SUPABASE_TABLE || 'human_game_sessions';
  if (!supabaseUrl || !serviceKey) {
    writeLocalPayload(payload);
    return;
  }

  const endpoint = buildHumanSessionsRestUrl(supabaseUrl, tableName);
  const post = (row: Record<string, unknown>) => fetch(endpoint, {
    method: 'POST',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Accept-Profile': 'public',
      'Content-Profile': 'public',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify({ game_id: payload.gameId, completed_at: payload.completedAt, ...row }),
  });
  // [사용자 2026-11-28 "로그 너무 많이 쌓여서 문제 되는거 아닌지" → Supabase 무료 DB 0.5GB 초과(511MB, 이 표가 485MB)]
  //   jsonb 그대로면 Postgres 기본 압축 후에도 판당 ~354KB, gzip이면 ~60KB(약 1/6) → 압축본(payload_gz, gzip→base64)만 넣고 payload는 비운다.
  //   읽는 쪽(replay.ts·scripts/fetchSupabaseGames.mjs)은 decodeHumanSessionRow로 둘 다 읽는다.
  //   표에 payload_gz 칸이 아직 없으면(다른 Supabase·스키마 변경 전) 예전처럼 jsonb로 다시 보낸다.
  let res = await post({ payload: null, payload_gz: zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'), { level: 9 }).toString('base64') });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (/payload_gz|PGRST204|null value in column "payload"/i.test(body)) {
      log(`Supabase에 payload_gz 칸이 없어 압축 없이 저장: ${body.slice(0, 120)}`, 'system', payload.gameId);
      res = await post({ payload });
    } else {
      throw new Error(`Supabase upload failed: ${res.status} ${body} (POST ${endpoint.replace(/\?.*$/, '')})`);
    }
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(
      `Supabase upload failed: ${res.status} ${body} (POST ${endpoint.replace(/\?.*$/, '')})`,
    );
  }
  log(`Human game dataset uploaded to Supabase: ${payload.gameId}`, 'system', payload.gameId);
}

/** [사용자 2026-09-02] 게임 저장 직후 통계 사이트 재빌드 트리거 — env 없으면 no-op(기존 서버 영향 0).
 *  - GitHub Actions: STATS_BUILD_HOOK_URL=https://api.github.com/repos/<owner>/<repo>/dispatches
 *    + STATS_BUILD_HOOK_TOKEN=repo 권한 PAT → repository_dispatch(event_type: game-finished)
 *  - Netlify 빌드훅 등 무인증 POST: URL만 설정하면 {gameId}를 body로 POST */
async function triggerStatsRebuild(gameId: string) {
  const url = process.env.STATS_BUILD_HOOK_URL;
  if (!url) return;
  const token = process.env.STATS_BUILD_HOOK_TOKEN;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: token
        ? { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' }
        : { 'Content-Type': 'application/json' },
      body: JSON.stringify(token ? { event_type: 'game-finished', client_payload: { gameId } } : { gameId }),
    });
    log(`Stats rebuild hook: HTTP ${res.status} (${gameId})`, 'system', gameId);
  } catch (e) {
    log(`Stats rebuild hook failed: ${(e as Error)?.message}`, 'error', gameId);
  }
}

export async function exportHumanGameDataset(game: GaiaGameState & {
  id?: string;
  createdAt?: number;
  botPlayerIds?: string[];
  humanActionJournal?: HumanActionJournalEntry[];
}) {
  if ((game as any).simulation || (game as any).replay) return; // 리플레이 관전 방은 저장 안 함
  // 진짜 사람이 한 명도 없으면(= self-play / head2head 등 봇 전용 게임) 사람 데이터셋에 저장하지 않는다.
  // (러너들이 data/human-games / Supabase 를 오염시키던 문제 수정)
  const playerIds = Object.keys(game.players ?? {});
  const hasRealHuman = playerIds.some(id => !(game.botPlayerIds ?? []).includes(id));
  if (!hasRealHuman) return;
  const payload = buildPayload(game);
  if (payload.actionJournal.length === 0 && payload.gameLog.length === 0) return;

  const storage = (process.env.HUMAN_LOG_STORAGE || '').toLowerCase();
  const hasSupabaseCreds = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (storage === 'supabase' || (hasSupabaseCreds && storage !== 'local')) {
    // [사용자 2026-11-01] Supabase 무료 DB 용량 초과(104%) 등으로 업로드가 거부되면 기록이 통째로 사라지던 문제 →
    //   실패 시 서버 디스크(data/human-games)에 남겨 rsync로 회수할 수 있게 한다.
    try {
      await uploadToSupabase(payload);
    } catch (e) {
      log(`${(e as Error)?.message} → 로컬 저장으로 대체`, 'error', payload.gameId);
      writeLocalPayload(payload);
      return;
    }
    void triggerStatsRebuild(payload.gameId); // 업로드 성공 후 통계 사이트 재빌드 (fire-and-forget)
    return;
  }
  writeLocalPayload(payload);
}

// Gaia 종족 id → 점수사이트(PythonAnywhere) 한글 종족명.
// 게임 코드 주석의 한글 라벨(파이락/모웨이드/매안/하이브/란티다/글린/아이타 등) + 점수사이트 RACE_COLORS
// 색상 페어(모행성 색)로 18개 전부 1:1 확정. 추측 아님.
const FACTION_KO: Record<string, string> = {
  terran: '테란', lantids: '란티다',
  hadsch_hallas: '하드쉬', ivits: '하이브',
  geodens: '기오덴', bal_tak: '발타크',
  xenos: '제노스', gleens: '글린',
  taklons: '타클론', ambas: '엠바스',
  bescods: '매안', firaks: '파이락',
  itars: '아이타', nevlas: '네블라',
  moweyip: '모웨이드', space_giants: '스자',
  tinkeroids: '팅커로이드', darkanians: '다카니안',
};

/**
 * [사용자 2026-09-15] 기록 사이트 뱃지 자동 부여 — 종료 시 판정해 제출 페이로드 `badges`에 실어 보낸다.
 * badge_id 는 기록 사이트 badges.json 의 custom_badges[].id 와 같아야 한다(다르면 사이트가 unknown 으로 돌려주고 무시).
 * 판정은 scripts/badgeHolders.mjs(과거 로그 기준)와 같은 조건. "승리" = 최고점(동점 포함).
 */
export const BADGE_RULES: { id: string; name: string; test: (p: PlayerState & { artifacts?: string[]; gaiaPlanets?: number; homePlanets?: number; firstRoundOneAction?: { action: string; details?: string }; usedShipNav?: boolean; roundOneFormers?: number; boardPowerActions?: number; qicActions?: number }) => boolean }[] = [
  { id: 'federation14-win', name: '무한거리 광산 연방 먹고 승리',
    test: (p) => getFederationEntries(p).some((f) => f.rewardId === 'ship-fed-mine-free') },
  { id: 'artifact4-win', name: '계란(인공물) 4개 먹고 승리',
    test: (p) => (p.artifacts ?? []).length >= 4 },
  { id: 'no-ship-win', name: '우주선 안 들어가고 승리',
    test: (p) => !((p.scoreBreakdown as any)?.other ?? []).some((o: any) => o?.source === '우주선 입장') },
  { id: 'advtech4-win', name: '고급 기술 타일 4개 먹고 승리',
    test: (p) => (p.techTiles ?? []).filter((t) => String(t).startsWith('adv-')).length >= 4 },
  { id: 'tech-3k-win', name: 'ACT 3K 기술 타일 먹고 승리',
    test: (p) => (p.techTiles ?? []).includes('adv-act-3k' as any) },
  // [사용자 2026-09-16] 일반 기술 타일 9종 전부 획득(고급 타일로 덮은 것 포함) + 타일이 종족 능력으로 쏟아지는 아이타·파이락 제외.
  //   실측(사람 4인 319판): 9종 완성 18석 중 11석 아이타·4석 파이락 → 나머지 종족은 4석뿐인 희귀 기록.
  { id: 'normal_tech9_other_factions', name: '일반 기술 타일 9종 전부 획득 (아이타·파이락 제외)',
    test: (p) => !['itars', 'firaks'].includes(String(p.faction ?? ''))
      && new Set([...(p.techTiles ?? []), ...(p.coveredTechTiles ?? [])].map(String).filter((t) => NORMAL_TECH9.has(t))).size >= 9 },
  // [사용자 2026-09-17] 가이아 행성 10개 이상에 건물을 짓고 승리. 가이아포밍한 초차원도 종료 시점 type이 'gaia'라 함께 세진다.
  //   실측(사람 4인 327판): 10개 이상 17회·11명 중 1위는 4명뿐(최고 기록 11개).
  //   gaiaPlanets는 computeBadgeAwards가 game.map을 훑어 미리 얹어준다(PlayerState엔 보유 행성이 없음).
  { id: 'gaia10-win', name: '가이아 행성 10개 먹고 승리',
    test: (p) => (p.gaiaPlanets ?? 0) >= 10 },
  // [사용자 2026-09-17] 모행성(자기 종족 홈 행성 타입) 행성을 시작 배치 말고는 하나도 추가로 점령하지 않고 승리.
  //   시작 광산 2개 종족만 대상 — 1개로 시작하는 모웨이드·스자·하이브·팅커로이드·다카니안은 '안 늘렸다'가 거저 되고
  //   제노스는 3개로 시작해 기준이 다르다(실측: 초기배치 외 0개 1위 32회 중 18회가 프로토 2종).
  //   시작 광산을 행성의회·아카데미로 키우는 건 무관(타일 수만 본다) — 실측 달성자 10명 전원이 업그레이드했다.
  //   homePlanets는 computeBadgeAwards가 game.map을 훑어 얹어준다. 맵이 없으면 undefined → Infinity로 거르게 둔다(오부여 방지).
  { id: 'no-extra-home-win', name: '모행성 안 늘리고 승리',
    test: (p) => (FACTIONS.find((f) => f.id === p.faction)?.startingMines ?? 2) === 2 && (p.homePlanets ?? Infinity) <= 2 },
  // [사용자 2026-09-22] 기동력이 느린 하이브(이비츠)로 최종미션 '섹터 수'(건물을 둔 섹터가 가장 많은 사람 18점) 1등 + 게임 1위.
  //   finalMissionDetails는 최종 채점(gameState) 뒤 저장되므로 여기서 읽을 수 있다. 다른 뱃지처럼 봇 게임·인원 제한 없음.
  //   실측(완주 게임 전체): 하이브가 섹터 미션 있던 판 12판 중 18점 1등 4회, 그중 게임 1위는 3명 —
  //   Sss(8/15, 봇 3명 상대 222점)·구구(9/6, 2P 봇 상대 297점)·디애박(9/21, 사람 4인 198점 = 사람 게임 첫 달성).
  { id: 'ivits-sectors-win', name: '느린 하이브로 섹터 미션 1등하고 승리',
    test: (p) => p.faction === 'ivits'
      && (((p.scoreBreakdown as any)?.finalMissionDetails ?? []) as { missionId?: string; vp?: number }[]).some((m) => m.missionId === 'fm_sectors' && m.vp === 18) },
  // [사용자 2026-10-22] 파워 수령(리치)에 낸 승점 = scoreBreakdown.powerReceived(서버가 수령 때마다 누적).
  //   값이 없으면(옛 판) 부여하지 않는다 — 0으로 오인해 '한 점도 못 내줘'를 잘못 주지 않게.
  //   실측(사람 4인 완주): 0점 우승 3회(디애박 9/15·마루 9/26·란란 10/8), 35점+ 우승 5회(최고 군성 10/14 38점).
  { id: 'leech0-win', name: '한 점도 못 내줘 (파워 수령 0점 지불 우승)',
    test: (p) => (p.scoreBreakdown as any)?.powerReceived === 0 },
  { id: 'leech35-win', name: '점수는 나중에 벌면 돼 (파워 수령 35점 이상 지불 우승)',
    test: (p) => Number((p.scoreBreakdown as any)?.powerReceived) >= 35 },
  // [사용자 2026-11-06] 1라운드 첫 행동으로 이웃 없는 교역소(광석 2·돈 6)를 짓고 승리.
  //   '첫 행동'은 프리 액션·파워 태우기·수입 순서·보너스 선택 같은 턴 아닌 기록을 건너뛴 첫 기록(firstRoundOneAction).
  //   실측(사람 4인 완주 전체): 이렇게 시작한 판 22판 중 1위 5회 — 아이페르 8/7·가야 8/11·준 9/24·mks 10/24·쿠니 10/27.
  { id: 'lonely-trading-station-win', name: '외로운 교역소 (1라 첫 행동 2광 6돈 교역소로 시작해 승리)',
    test: (p) => p.firstRoundOneAction?.action === 'Upgraded to Trading Station' && /^2O, 6C/.test(p.firstRoundOneAction.details ?? '') },
  // [사용자 2026-11-06] 항법 트랙을 시작 단계에서 한 칸도 안 올리고(기술 타일·리벨리온 포함) 우주선 Nav+1 기술도 안 쓰고 승리.
  //   하이브는 큐빗으로 거리를 늘리는 게 기본이라 쉬워서 제외. 시작 항법은 종족 startingTech(글린·엠바스 등은 1).
  //   실측(사람 4인 완주 전체): 하이브 제외 9회 — 마루·가야·시리·jjc 등.
  { id: 'no-navigation-win', name: '항법 없이 승리 (항법 한 칸·우주선 Nav+1 없이, 하이브 제외)',
    test: (p) => p.faction !== 'ivits' && !p.usedShipNav
      && (p.research?.navigation ?? 0) === (FACTIONS.find((f) => f.id === p.faction)?.startingTech?.navigation ?? 0) },
  // [사용자 2026-12-11] 테란으로 1라운드에 포머를 하나도 안 놓고(가이아 프로젝트 없이) 승리.
  //   포머 설치는 파워 액션·부스터·TF Mars 경유 모두 'Placed Gaiaformer' 로그 하나로 남는다(롤백분 제외).
  //   실측(사람 4인 완주, 10/28): 1라 포머 안 쓴 테란 40판 중 1위 4회 — 승률 10%(쓴 판 21%).
  { id: 'terran-r1-no-former-win', name: '테란 포머 보존 (1라운드 포머 없이 테란 승리)',
    test: (p) => p.faction === 'terran' && p.roundOneFormers === 0 },
  // [사용자 2026-12-11] 연구 보드 공용 파워 액션 칸(지식 3·2, 테라포밍 2·1, 크레딧 7, 광석 2, 파워 토큰 2)을 한 번도 안 쓰고 승리.
  //   기록 'Power Action' 하나로 셈(롤백분 제외). 우주선 액션·기술 타일/부스터 액션·프리 액션 파워 환전은 무관.
  //   로그가 없으면(undefined) 주지 않는다. 실측(사람 4인 완주): 7회·5명 — 시리×2·하이×2·란란·쑥부인·지수홍.
  { id: 'no-power-action-win', name: '공용 칸 사절 (보드 파워 액션 없이 승리)',
    test: (p) => p.boardPowerActions === 0 },
  // [사용자 2026-12-11] 정큐 액션 4칸(우주선마다 첫 칸 1개: 리벨리온 기술 타일 3Q·트왈라잇 연방 재수령 3Q·TF마스 타일 수+2VP 2Q·이클립스 행성 유형+2VP 2Q)을
  //   한 번도 안 쓰고 승리. 글린은 정큐가 광석으로 바뀌어 쉬우므로 제외. 인공물 경유 연방 재수령은 정큐 액션 아님.
  //   로그가 없으면(undefined) 주지 않는다. 실측(사람 4인 완주): 0회 쓴 판 승률 12%(5회+ 33%), 글린 제외 14회.
  { id: 'no-qic-action-win', name: '정큐 무소유 (정큐 액션 없이 승리, 글린 제외)',
    test: (p) => p.faction !== 'gleens' && p.qicActions === 0 },
];
/** 정큐 액션 로그 — scripts/badgeHolders.mjs QIC_ACTION_LOGS와 같은 목록 */
export const QIC_ACTION_LOGS = new Set(['Rebellion: Gain tech tile', 'TF Mars: Tech tiles + 2 VP', 'Eclipse: Planet types + 2 VP', 'Twilight: Spaceship Fed', 'Twilight: Federation benefit']);
/** 타일 장인 — scripts/badgeHolders.mjs와 같은 조건 */
export const TILE_MASTER = { id: 'tech-tile-80-win', name: '타일 장인', minVp: 80 };
export const TILE_MASTER_TILES = /^(adv-|tech-gaia-3vp$|tech-imm-7vp$)/;
/** 턴으로 치지 않는 로그(1라 첫 행동 판정에서 건너뜀) — scripts/badgeHolders.mjs와 같은 목록 */
const NON_TURN_LOG_ACTIONS = new Set(['Free Actions', 'Power Burn', 'Selected Bonus', 'Income Order', 'Round Start', 'Undo Free Action', 'Received Power', 'Tinkeroid: Round Special']);
/** 일반 기술 타일 9종 id (shared ALL_TECH_TILES 중 tech-*; adv-/ship-tech- 제외) */
const NORMAL_TECH9 = new Set(['tech-inc-1o-1p', 'tech-inc-4c', 'tech-inc-1k-1c', 'tech-imm-7vp', 'tech-imm-1k-planet', 'tech-imm-1o-1q', 'tech-gaia-3vp', 'tech-big-4str', 'tech-act-4p']);

/** 이 판에서 부여할 뱃지 목록 [{badge_id, player, note, date}] — 승자(최고점, 동점 모두)만 대상.
 *  note/date: [사용자 2026-09-16] 기록 사이트 admin이 '이름 | 엠바스 184점 1위 | 2026-08-05' 양식으로 보유자 문구를 쓰고 있어
 *  자동 부여도 같은 양식이 되도록 종족·점수·순위 문구와 종료 날짜(KST)를 함께 보낸다(사이트 award_badges가 notes/awarded에 반영). */
export function computeBadgeAwards(game: GaiaGameState): { badge_id: string; player: string; badge_name: string; note: string; date: string }[] {
  const players = Object.values(game.players ?? {});
  if (!players.length) return [];
  const top = Math.max(...players.map((p) => p.score ?? 0));
  const endMs = Number((game as any).completedAt) || Date.now();
  const date = new Date(endMs + 9 * 3600 * 1000).toISOString().slice(0, 10); // KST 날짜
  const out: { badge_id: string; player: string; badge_name: string; note: string; date: string }[] = [];
  // 보유 가이아 행성 수는 PlayerState가 아니라 맵에만 있어 규칙 실행 전에 미리 센다(gaia10-win용).
  const gaiaPlanets: Record<string, number> = {};
  for (const t of (game.map ?? [])) {
    if (!t?.ownerId || !t.structure || t.type !== 'gaia') continue;
    gaiaPlanets[t.ownerId] = (gaiaPlanets[t.ownerId] ?? 0) + 1;
  }
  // 모행성 타일 수도 마찬가지(no-extra-home-win용). 맵이 비었으면 아예 넣지 않아 규칙이 undefined로 떨어지게 한다.
  const homePlanets: Record<string, number> = {};
  if ((game.map ?? []).length) {
    for (const [pid, p] of Object.entries(game.players ?? {})) {
      const home = FACTIONS.find((f) => f.id === p.faction)?.homePlanet;
      if (!home) continue;
      homePlanets[pid] = game.map.filter((t) => t.ownerId === pid && t.structure && t.type === home).length;
    }
  }
  // 1라운드 첫 행동(lonely-trading-station-win용) — 롤백된 기록·턴 아닌 기록은 건너뛴다.
  const firstRoundOneAction: Record<string, { action: string; details?: string }> = {};
  for (const e of (game.gameLog ?? [])) {
    if (e.round !== 1 || e.rolledBack || firstRoundOneAction[e.playerId] || NON_TURN_LOG_ACTIONS.has(e.action)) continue;
    firstRoundOneAction[e.playerId] = { action: e.action, details: e.details };
  }
  // 우주선 Nav+1 기술을 쓴 사람(no-navigation-win용)
  const usedShipNav = new Set((game.gameLog ?? []).filter((e) => !e.rolledBack && e.action === 'Ship Tech: Nav+1').map((e) => e.playerId));
  // 1라운드에 놓은 포머 수(terran-r1-no-former-win용) — 롤백된 기록 제외
  const roundOneFormers: Record<string, number> = {};
  for (const e of (game.gameLog ?? [])) {
    if (e.round === 1 && !e.rolledBack && e.action === 'Placed Gaiaformer') roundOneFormers[e.playerId] = (roundOneFormers[e.playerId] ?? 0) + 1;
  }
  // 보드 파워 액션 사용 횟수(no-power-action-win용) — 1라운드 이후 기록이 있는 사람만 0으로 시작(로그 없는 판 오부여 방지)
  const boardPowerActions: Record<string, number> = {};
  for (const e of (game.gameLog ?? [])) {
    if (e.rolledBack || !((e.round ?? 0) >= 1)) continue;
    boardPowerActions[e.playerId] = (boardPowerActions[e.playerId] ?? 0) + (e.action === 'Power Action' ? 1 : 0);
  }
  // 정큐 액션 횟수(no-qic-action-win용) — 1라운드 이후 기록이 있는 사람만 0으로 시작(로그 없는 판 오부여 방지)
  const qicActions: Record<string, number> = {};
  for (const e of (game.gameLog ?? [])) {
    if (e.rolledBack || !((e.round ?? 0) >= 1)) continue;
    qicActions[e.playerId] = (qicActions[e.playerId] ?? 0) + (QIC_ACTION_LOGS.has(e.action) ? 1 : 0);
  }
  const architect = missionArchitectWinner(game);
  const minimalist = new Map(minimalistWinners(game).map((m) => [m.playerId, m.turns]));
  // [사용자 2026-12-11] 타일 장인: 고급 기술 타일 + 일반 '가이아 광산마다 3VP'·'즉시 7VP' 타일 득점 합(scoreBreakdown.techTiles) 80점 이상 1위.
  //   실측(사람 4인 완주): 13회·9명 — 고급 타일만 80점은 4회라 너무 드물어 두 일반 점수 타일을 더했다.
  const tileVp = (p: PlayerState) => ((((p.scoreBreakdown as any)?.techTiles ?? []) as { tileId?: string; vp?: number }[])
    .filter((t) => TILE_MASTER_TILES.test(t.tileId ?? '')).reduce((s, t) => s + (Number(t.vp) || 0), 0));
  for (const [pid, p] of Object.entries(game.players ?? {})) {
    if ((p.score ?? 0) !== top || !p.name) continue;
    const note = `${FACTION_KO[String(p.faction)] ?? String(p.faction ?? '')} ${p.score ?? 0}점 1위`;
    if (architect?.playerId === pid) {
      out.push({ badge_id: MISSION_ARCHITECT.id, badge_name: MISSION_ARCHITECT.name, player: p.name,
        note: `라운드 미션 ${architect.total}점 · ${note}`, date });
    }
    if (minimalist.has(pid)) {
      out.push({ badge_id: MINIMALIST.id, badge_name: MINIMALIST.name, player: p.name,
        note: `${minimalist.get(pid)}턴 · ${note}`, date });
    }
    const tv = tileVp(p);
    if (tv >= TILE_MASTER.minVp) {
      out.push({ badge_id: TILE_MASTER.id, badge_name: TILE_MASTER.name, player: p.name, note: `기술 타일 ${tv}점 · ${note}`, date });
    }
    for (const r of BADGE_RULES) {
      try { if (r.test({ ...p, gaiaPlanets: gaiaPlanets[pid] ?? 0, homePlanets: homePlanets[pid], firstRoundOneAction: firstRoundOneAction[pid], usedShipNav: usedShipNav.has(pid), roundOneFormers: roundOneFormers[pid] ?? 0, boardPowerActions: boardPowerActions[pid], qicActions: qicActions[pid] } as any)) out.push({ badge_id: r.id, player: p.name, badge_name: r.name, note, date }); } catch { /* 규칙 하나가 깨져도 제출은 계속 */ }
    }
  }
  return out;
}

/**
 * 4인 전원 사람게임 종료 시 점수사이트(PythonAnywhere)에 자동 제출.
 * fire-and-forget: 점수사이트가 죽어도 게임엔 영향 없음(예외는 호출부에서 로그만).
 * SCORE_SITE_URL / SCORE_SITE_TOKEN 둘 다 있어야 동작(미설정이면 조용히 스킵).
 */
export async function submitToScoreSite(game: GaiaGameState & {
  id?: string;
  botPlayerIds?: string[];
  simulation?: boolean;
}) {
  if (game.simulation || (game as any).replay) return;
  const url = process.env.SCORE_SITE_URL;
  const token = process.env.SCORE_SITE_TOKEN;
  if (!url || !token) return; // 미설정이면 조용히 스킵

  const playerIds = Object.keys(game.players ?? {});
  const botIds = new Set(game.botPlayerIds ?? []);
  // 점수사이트는 정확히 4인 게임만 받는다. 봇이 하나라도 끼면 제출하지 않음.
  if (playerIds.length !== 4) return;
  if (playerIds.some(id => botIds.has(id))) return;

  const players = playerIds.map((id) => {
    const p = game.players[id]!;
    const bidding = (p as any).factionBidVp ?? 0;
    const finalScore = p.score ?? 0; // 이 시점 score엔 이미 비딩이 차감돼 있음(= 점수사이트 최종점수)
    const race = FACTION_KO[String(p.faction)];
    // 픽 순서(selectedTurnOrder) 우선, 없으면 종료 시점 turnOrder 인덱스로 대체.
    // 점수사이트 턴/픽 컬럼은 "N턴" 형식이어야 턴순 통계(int(x.replace('턴',''))) 에 집계됨.
    const seat = (p as any).selectedTurnOrder ?? ((game.turnOrder ?? playerIds).indexOf(id) + 1);
    return {
      name: p.name ?? '',
      race,
      bidding,
      start_turn: `${seat}턴`,
      end_score: finalScore + bidding, // 점수사이트: end_score − bidding = 최종점수(=finalScore)로 역산됨
    };
  });

  // 매핑 안 되는 종족이 하나라도 있으면 통계 오염 방지 위해 제출 취소
  const bad = players.find((pl) => !pl.race);
  if (bad) {
    log(`Score site submit skipped: unknown faction mapping (${JSON.stringify(playerIds.map(id => game.players[id]?.faction))})`, 'error', game.id);
    return;
  }

  // [뱃지 자동 부여] 승자의 뱃지 달성을 같은 요청에 실어 보냄(사이트가 badges.json 보유자에 추가).
  const badges = computeBadgeAwards(game);
  if (badges.length) log(`Badge awards: ${badges.map((b) => `${b.player}:${b.badge_id}`).join(', ')}`, 'game', game.id);

  const endpoint = url.replace(/\/+$/, '') + '/api/submit-game';
  // 점수사이트가 응답 없이 멈춰도 promise가 무한 대기하지 않도록 10초 타임아웃(매달린 소켓 누적 방지).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Gaia-Token': token },
      body: JSON.stringify({ game_id: game.id, players, badges }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Score site submit failed: ${res.status} ${body}`);
    }
    const result = await res.json().catch(() => null) as { badges_added?: unknown[]; badges_unknown?: unknown[] } | null;
    log(`Score submitted to score site: ${game.id}${result?.badges_added?.length ? ` · 뱃지 ${result.badges_added.length}건 부여` : ''}${result?.badges_unknown?.length ? ` · 사이트에 없는 뱃지 id: ${JSON.stringify(result.badges_unknown)}` : ''}`, 'system', game.id);
  } finally {
    clearTimeout(timer);
  }
}
