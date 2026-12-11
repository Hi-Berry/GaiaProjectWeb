// 채택된 뱃지(업적) 달성자 목록 — 사용자가 실제로 넣은 뱃지만. 사용: node scripts/badgeHolders.mjs
// 기준: 사람 4인 게임(표준 필터, 계정 통합·제외 게임 적용). 새 뱃지가 채택되면 BADGES에 조건 하나 추가.
// 후보 탐색(아직 뱃지 아닌 희귀 기록)은 scripts/achievementCandidates.mjs.
import { loadGames, canon, gameRanks } from '../stats-site/lib/common.mjs';
import { FACTION_KO } from '../stats-site/lib/factions.mjs';
import { FACTIONS } from '../shared/gameConfig.ts';
import { MISSION_ARCHITECT, missionArchitectWinner } from '../shared/missionArchitect.ts';
import { MINIMALIST, minimalistWinners } from '../shared/turnCount.ts';

/** 정큐 액션 로그 — 서버 humanGameLogger QIC_ACTION_LOGS와 같은 목록 */
const QIC_ACTION_LOGS = new Set(['Rebellion: Gain tech tile', 'TF Mars: Tech tiles + 2 VP', 'Eclipse: Planet types + 2 VP', 'Twilight: Spaceship Fed', 'Twilight: Federation benefit']);
const fedIds = (p) => (p.federations ?? []).map((f) => (typeof f === 'string' ? f : f.rewardId));
/** 한 판에서 그 사람이 집은 인공물 수 — gameLog의 art-* tileId로 셈(연방 혜택 인공물은 ship-fed-* 줄이 따라붙어 중복되므로 art-만) */
const artifactCount = (g, pid) => new Set((g.gameLog ?? []).filter((e) => e.playerId === pid && /^Artifact/.test(e.action ?? '') && /^art-/.test(e.tileId ?? '')).map((e) => `${e.tileId}@${e.timestamp}`)).size;
const NORMAL_TECH9 = new Set(['tech-inc-1o-1p', 'tech-inc-4c', 'tech-inc-1k-1c', 'tech-imm-7vp', 'tech-imm-1k-planet', 'tech-imm-1o-1q', 'tech-gaia-3vp', 'tech-big-4str', 'tech-act-4p']);
/** 게임 중 획득한 일반 기술 타일 9종 집합 — 고급 타일로 덮여 종료 techTiles에서 빠진 것도 포함 (Gained Tech Tile / Rebellion / Advanced Tech Tile 로그의 tileId·details) */
const normalTechAcquired = (g, pid) => {
  const got = new Set();
  for (const e of (g.fullGameLog ?? g.gameLog ?? [])) {
    if (e.playerId !== pid || !/Gained Tech Tile|Rebellion: Gained Tech|Advanced Tech Tile/.test(e.action ?? '')) continue;
    for (const id of [e.tileId, ...((e.details ?? '').match(/(?<![a-z-])tech-[a-z0-9-]+/g) ?? [])]) if (NORMAL_TECH9.has(id)) got.add(id);
  }
  return got;
};
const shipEntries = (p) => (p.scoreBreakdown?.other ?? []).filter((o) => o.source === '우주선 입장').length;
/** 그 사람이 건물을 지은 가이아 행성 수 — 가이아포밍한 초차원도 저장 시점 type이 'gaia'라 함께 세진다(isGaiaformed 플래그 불필요) */
/** 종족 id → 홈 행성 타입 / 시작 광산 수 (shared 설정을 그대로 읽는다 — 여기 다시 적으면 갈라진다) */
const HOME = Object.fromEntries(FACTIONS.map((f) => [f.id, f.homePlanet]));
const START_NAV = Object.fromEntries(FACTIONS.map((f) => [f.id, f.startingTech?.navigation ?? 0]));
const START_MINES = Object.fromEntries(FACTIONS.map((f) => [f.id, f.startingMines ?? 2]));
/** 그 사람이 건물을 올린 모행성 타입 타일 수 (시작 광산 포함) */
const homePlanets = (g, pid, faction) => (g.map ?? []).filter((t) => t.ownerId === pid && t.structure && t.type === HOME[faction]).length;
/** 턴으로 치지 않는 로그 — 서버 humanGameLogger NON_TURN_LOG_ACTIONS와 같은 목록 */
const NON_TURN_LOG_ACTIONS = new Set(['Free Actions', 'Power Burn', 'Selected Bonus', 'Income Order', 'Round Start', 'Undo Free Action', 'Received Power', 'Tinkeroid: Round Special']);
/** 그 사람의 1라운드 첫 행동 로그 */
const firstRoundOneAction = (g, pid) => (g.gameLog ?? []).find((e) => e.playerId === pid && e.round === 1 && !e.rolledBack && !NON_TURN_LOG_ACTIONS.has(e.action));
const gaiaPlanets = (g, pid) => (g.map ?? []).filter((t) => t.ownerId === pid && t.structure && t.type === 'gaia').length;

/** 뱃지 정의: id, 이름, 조건(g, pid, p, won) → boolean.  won = 그 판 1위(동점 포함) */
export const BADGES = [
  { ...MISSION_ARCHITECT, test: (g, pid) => missionArchitectWinner(g)?.playerId === pid },
  // [사용자 2026-12-11] 50턴 이하로 1위(사람 4인·친선전 제외). 턴 세기는 shared/turnCount.ts — 서버와 같은 판정.
  { id: MINIMALIST.id, name: MINIMALIST.name, test: (g, pid) => minimalistWinners(g).some((m) => m.playerId === pid) },
  // [사용자 2026-12-11] 고급 기술 타일 + 일반 '가이아 광산마다 3VP'·'즉시 7VP' 득점 합 80점 이상 1위. 서버 TILE_MASTER와 같은 조건.
  { id: 'tech-tile-80-win', name: '타일 장인 (고급 타일+가3·7점 타일 80점 이상 승리)',
    test: (g, pid, p, won) => won && (p.scoreBreakdown?.techTiles ?? []).filter((t) => /^(adv-|tech-gaia-3vp$|tech-imm-7vp$)/.test(t.tileId ?? '')).reduce((s, t) => s + (Number(t.vp) || 0), 0) >= 80 },
  { id: 'win-free-mine-fed', name: '무한거리 광산 연방 먹고 승리', test: (g, pid, p, won) => won && fedIds(p).includes('ship-fed-mine-free') },
  { id: 'win-4-artifacts', name: '계란(인공물) 4개 먹고 승리', test: (g, pid, p, won) => won && artifactCount(g, pid) >= 4 },
  { id: 'win-no-ship', name: '우주선 안 들어가고 승리', test: (g, pid, p, won) => won && shipEntries(p) === 0 },
  { id: 'win-4-adv-tiles', name: '고급 기술 타일 4개 먹고 승리', test: (g, pid, p, won) => won && (p.techTiles ?? []).filter((t) => t.startsWith('adv-')).length >= 4 },
  { id: 'win-act-3k', name: 'ACT 3K 기술 타일 먹고 승리', test: (g, pid, p, won) => won && (p.techTiles ?? []).includes('adv-act-3k') },
  // [사용자 2026-09-16] 일반 9종 전부(덮은 것 포함, 획득 로그 기준 — 저장 players엔 coveredTechTiles가 없음) + 아이타·파이락 제외. 서버 id와 동일.
  { id: 'normal_tech9_other_factions', name: '일반 기술 타일 9종 전부 획득 (아이타·파이락 제외)', winOnly: false,
    test: (g, pid, p, won) => !['itars', 'firaks'].includes(p.faction) && normalTechAcquired(g, pid).size >= 9 },
  // [사용자 2026-09-17] 가이아 행성 10개 이상 + 1위. 서버 BADGE_RULES와 같은 id.
  //   실측(사람 4인 327판): 10개 이상 17회·11명 중 1위는 4명뿐(최고 11개).
  { id: 'gaia10-win', name: '가이아 행성 10개 먹고 승리',
    test: (g, pid, p, won) => won && gaiaPlanets(g, pid) >= 10 },
  // [사용자 2026-09-17] 모행성을 시작 배치 말고는 추가로 점령하지 않고 1위. 시작 광산 2개 종족만 대상(1개 종족은 거저 됨, 제노스는 3개).
  //   시작 광산을 행성의회·아카데미로 키우는 건 무관 — 타일 수만 본다(실측 달성자 10명 전원이 업그레이드함).
  { id: 'no-extra-home-win', name: '모행성 안 늘리고 승리',
    test: (g, pid, p, won) => won && START_MINES[p.faction] === 2 && (g.map ?? []).length > 0 && homePlanets(g, pid, p.faction) <= 2 },
  // [사용자 2026-09-22] 하이브(이비츠)로 최종미션 '섹터 수' 1등(18점) + 1위. 서버 BADGE_RULES와 같은 id. 실측 달성: Sss(8/15)·구구(9/6, 2P)·디애박(9/21).
  { id: 'ivits-sectors-win', name: '느린 하이브로 섹터 미션 1등하고 승리',
    test: (g, pid, p, won) => won && p.faction === 'ivits' && ((p.scoreBreakdown ?? {}).finalMissionDetails ?? []).some((m) => m.missionId === 'fm_sectors' && m.vp === 18) },
  // [사용자 2026-10-22] 파워 수령에 낸 승점(scoreBreakdown.powerReceived) 0점 / 35점 이상 + 1위. 서버 BADGE_RULES와 같은 id.
  { id: 'leech0-win', name: '한 점도 못 내줘 (파워 수령 0점 지불 우승)',
    test: (g, pid, p, won) => won && (p.scoreBreakdown ?? {}).powerReceived === 0 },
  { id: 'leech35-win', name: '점수는 나중에 벌면 돼 (파워 수령 35점 이상 지불 우승)',
    test: (g, pid, p, won) => won && Number((p.scoreBreakdown ?? {}).powerReceived) >= 35 },
  // [사용자 2026-11-06] 1라 첫 행동으로 이웃 없는 교역소(2O, 6C)를 짓고 1위. 서버 BADGE_RULES와 같은 id.
  { id: 'lonely-trading-station-win', name: '외로운 교역소 (1라 첫 행동 2광 6돈 교역소로 시작해 승리)',
    test: (g, pid, p, won) => { const e = firstRoundOneAction(g, pid); return won && e?.action === 'Upgraded to Trading Station' && /^2O, 6C/.test(e.details ?? ''); } },
  // [사용자 2026-11-06] 항법을 시작 단계에서 한 칸도 안 올리고 우주선 Nav+1도 안 쓰고 1위. 하이브 제외. 서버 BADGE_RULES와 같은 id.
  { id: 'no-navigation-win', name: '항법 없이 승리 (항법 한 칸·우주선 Nav+1 없이, 하이브 제외)',
    test: (g, pid, p, won) => won && p.faction !== 'ivits' && (p.research?.navigation ?? 0) === START_NAV[p.faction]
      && !(g.gameLog ?? []).some((e) => e.playerId === pid && !e.rolledBack && e.action === 'Ship Tech: Nav+1') },
  // [사용자 2026-12-11] 테란으로 1라운드에 포머를 하나도 안 놓고 1위. 서버 BADGE_RULES와 같은 id.
  { id: 'terran-r1-no-former-win', name: '테란 포머 보존 (1라운드 포머 없이 테란 승리)',
    test: (g, pid, p, won) => won && p.faction === 'terran'
      && !(g.gameLog ?? []).some((e) => e.playerId === pid && e.round === 1 && !e.rolledBack && e.action === 'Placed Gaiaformer') },
  // [사용자 2026-12-11] 연구 보드 공용 파워 액션 칸('Power Action')을 한 번도 안 쓰고 1위. 서버 BADGE_RULES와 같은 id.
  { id: 'no-power-action-win', name: '공용 칸 사절 (보드 파워 액션 없이 승리)',
    test: (g, pid, p, won) => { const mine = (g.gameLog ?? []).filter((e) => e.playerId === pid && !e.rolledBack && e.round >= 1);
      return won && mine.length > 0 && !mine.some((e) => e.action === 'Power Action'); } },
  // [사용자 2026-12-11] 정큐 액션 4칸(우주선마다 첫 칸, 2Q·3Q 모두)을 한 번도 안 쓰고 1위, 글린 제외. 서버 BADGE_RULES·QIC_ACTION_LOGS와 같은 조건.
  { id: 'no-qic-action-win', name: '정큐 무소유 (정큐 액션 없이 승리, 글린 제외)',
    test: (g, pid, p, won) => { const mine = (g.gameLog ?? []).filter((e) => e.playerId === pid && !e.rolledBack && e.round >= 1);
      return won && p.faction !== 'gleens' && mine.length > 0 && !mine.some((e) => QIC_ACTION_LOGS.has(e.action)); } },
];

/** 게임이 끝난 날짜(KST) — 파일명 날짜는 UTC라 한국 시간 새벽 0~9시에 끝난 판이 전날로 찍힌다. 서버 자동 부여(computeBadgeAwards)도 종료 시각 KST. */
const endDateKst = (g, file) => {
  const ms = typeof g.completedAt === 'number' ? g.completedAt : Date.parse(g.completedAt ?? '');
  return Number.isFinite(ms) ? new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10) : file.slice(0, 10);
};
const games = loadGames();
const out = Object.fromEntries(BADGES.map((b) => [b.id, []]));
for (const { file, game: g } of games) {
  const ranks = gameRanks(g);
  for (const [pid, p] of Object.entries(g.players)) {
    const n = canon(p.name); const r = ranks.find((x) => x.name === n && x.faction === p.faction); const won = r?.rank === 1;
    for (const b of BADGES) if (b.test(g, pid, p, won)) out[b.id].push({ n, d: endDateKst(g, file), fac: FACTION_KO[p.faction] ?? p.faction, score: p.score ?? 0, id: g.gameId ?? file });
  }
}
console.log(`사람 4인 게임 ${games.length}판 기준 뱃지 달성자\n`);
for (const b of BADGES) {
  const list = out[b.id]; const by = {}; for (const x of list) (by[x.n] ??= []).push(x);
  console.log(`## ${b.name} — ${list.length}회 · ${Object.keys(by).length}명`);
  for (const [n, xs] of Object.entries(by).sort((a, b2) => b2[1].length - a[1].length)) console.log(`  ${n}${xs.length > 1 ? ` ×${xs.length}` : ''}: ${xs.map((x) => `${x.d} ${x.fac} ${x.score}점`).join(' / ')}`);
  if (!list.length) console.log('  (아직 없음)');
  console.log('');
}
