import type { GaiaGameState } from './gameConfig';

/**
 * [사용자 2026-12-11] 미니멀리스트 뱃지 — 50턴 이하로 1위.
 * 사람 4인(봇 없음) 판만 대상. 실측(사람 4인 완주 967판): 1위 평균 69.7턴, 50턴 이하 1위 5회·4명
 * (jjc 46 테란·이준상 46 글린·이준상 49 스자·하이브 49 글린·un 50 글린).
 */
export const MINIMALIST = { id: 'minimalist-50-turn-win', name: '미니멀리스트', maxTurns: 50 } as const;

type LogEntry = { round?: number; action?: string; details?: string; playerId?: string; rolledBack?: boolean };

/** 턴이 아닌 기록(프리 액션·파워 받기·수입·라운드 시작 등과 턴 밖에서 자동으로 붙는 보상) — 세지 않는다 */
const NON_TURN = new Set(['Free Actions', 'Power Burn', 'Income Order', 'Round Start', 'Undo Free Action', 'Received Power',
  'Tinkeroid: Round Special', 'Selected Faction', 'Selected Bonus Tile', 'Placed Starting Mine', 'Placed Starting Planetary Institute',
  'Final Mission', 'Game Finished', '', 'Terran Council', 'Itars PI', "Bal T'aks: Pass auto-convert", 'Taklons: Brain Stone',
  'Gaiaformer Returned', 'Taklons: Burn (B+T)', 'Economy Track Reward', 'Round Trading Station', 'Lost Planet (Nav 5)', 'Terra Reward']);
/** 앞 행동에 딸려 같은 턴에 찍히는 기록(타일·보상·종족 트리거) */
const CONTINUATION = new Set(['Federation Reward', 'Gained Tech Tile', 'Advanced Tech Tile', 'Advanced Tech: Advanced track',
  'Ship Tech: Nav+1', 'Ship Tech: Advanced track', 'Ship Tech: 1O 3K', 'Ship Tech: 2TF+Mine', 'Eclipse: Built mine on asteroid',
  'Eclipse: Research', 'Rebellion: Gained Tech Tile', 'Gleens: PI Federation', 'Space Giants: PI built', 'Lantida Council',
  'Geodens Council', 'Terraforming 5', 'Spaceship Fed', 'Bonus: Gaia Project']);
/** 다음 건설·입장을 같은 턴으로 이어 주는 기록(테라포밍·사거리·종족 특수 능력 등) */
const MODIFIER = /^(Darkanians PI|Space Giants: Special|Gleens: Special|Tinkeroid: Special|Tech Tile Bonus|Ship Tech: 2TF\+Mine|Gleens: Gaia building|Twilight: Spaceship Fed|Advanced TS built|Artifact: Spaceship Fed)$/;
const BUILD = /^Built Mine|^Built Parasitic|^Placed Gaiaformer|^Eclipse: Built/;
const enablesBuild = (e: LogEntry) => MODIFIER.test(e.action ?? '') || e.action === 'Built Mine on Proto'
  || (e.action === 'Federation Reward' && /mine/i.test(e.details ?? ''))
  || (e.action === 'Power Action' && /Terraform/.test(e.details ?? ''))
  || /^TF Mars: (3C|Gaia Project)/.test(e.action ?? '') || e.action === 'Twilight: +3 Range'
  || e.action === 'Bonus Action' || e.action === 'Bonus: Gaia Project'
  || (/Tech Action/.test(e.action ?? '') && /Terraform|Range/.test(e.details ?? ''));

/** 같은 사람이 끊김 없이 남긴 기록 묶음 안의 턴 수 — 혼자 남아 연속으로 둔 턴도 나눠 센다 */
function turnsInRun(run: LogEntry[]): number {
  let turns = 0, pendingBuild = false;
  let prev: LogEntry | undefined;
  for (const e of run) {
    const a = e.action ?? '';
    let cont = CONTINUATION.has(a);
    if (!cont && pendingBuild && (BUILD.test(a) || a === 'Entered Ship' || MODIFIER.test(a) || a === 'Rebellion: Mine → TS')) cont = true;
    if (!cont && a === 'Darkanians PI' && prev) cont = true;
    if (!cont && /^Artifact/.test(a) && prev && (/^Artifact/.test(prev.action ?? '') || prev.action === 'Entered Ship' || prev.action === 'Federation')) cont = true;
    if (!cont) { turns++; pendingBuild = false; }
    if (enablesBuild(e)) pendingBuild = true; else if (BUILD.test(a)) pendingBuild = false;
    prev = e;
  }
  return turns;
}

/**
 * 플레이어별 턴 수(1라운드부터, 패스 포함, 롤백 제외).
 * 검증(사람 4인 967판): 앞뒤가 다른 사람 턴이라 확실히 1턴인 구간 23만 6천 개 중 99.97%를 1턴으로 셈.
 */
export function countTurns(gameLog: readonly LogEntry[] | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  let run: LogEntry[] = [];
  const flush = () => { if (run.length && run[0].playerId) out[run[0].playerId] = (out[run[0].playerId] ?? 0) + turnsInRun(run); run = []; };
  for (const e of gameLog ?? []) {
    if (e.rolledBack || (e.round ?? 0) < 1 || NON_TURN.has(e.action ?? '')) continue;
    if (run.length && (run[0].round !== e.round || run[0].playerId !== e.playerId)) flush();
    run.push(e);
  }
  flush();
  return out;
}

/** 미니멀리스트 달성자(1위·동점 포함) playerId 목록 — 사람 4인(봇 없음) 판, 친선전 제외, 6라운드 완주만 */
export function minimalistWinners(game: Pick<GaiaGameState, 'players' | 'roundNumber' | 'botPlayerIds' | 'gameLog' | 'friendlyMatch'>): { playerId: string; turns: number }[] {
  const seats = Object.entries(game.players ?? {});
  if (game.roundNumber !== 6 || game.friendlyMatch || seats.length !== 4
    || seats.some(([id, p]) => game.botPlayerIds?.includes(id) || /^AI Bot/.test(p.name ?? ''))) return [];
  const top = Math.max(...seats.map(([, p]) => p.score ?? 0));
  const turns = countTurns(game.gameLog as LogEntry[]);
  return seats.filter(([id, p]) => (p.score ?? 0) === top && (turns[id] ?? 0) > 0 && turns[id] <= MINIMALIST.maxTurns)
    .map(([id]) => ({ playerId: id, turns: turns[id] }));
}
