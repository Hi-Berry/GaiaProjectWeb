import type { GaiaGameState } from './gameConfig';

export const MISSION_ARCHITECT = { id: 'round-mission-60-win', name: '미션 설계자' } as const;

/** 종료 상태 또는 같은 형태의 저장 로그. 0점인 라운드는 내역 자체가 없어도 된다. */
export function missionArchitectWinner(game: Pick<GaiaGameState, 'players' | 'roundNumber' | 'friendlyMatch' | 'botPlayerIds'>) {
  const seats = Object.entries(game.players ?? {});
  if (game.roundNumber !== 6 || game.friendlyMatch || seats.length !== 4 ||
      seats.some(([id, p]) => game.botPlayerIds?.includes(id) || !p.name?.trim() || /^AI Bot/.test(p.name) || !Number.isFinite(p.score)) ||
      new Set(seats.map(([, p]) => p.name.trim().toLowerCase())).size !== 4) return;

  const [first, second] = seats.sort(([, a], [, b]) => b.score - a.score);
  if (first[1].score === second[1].score) return;
  const entries = first[1].scoreBreakdown?.roundMissions;
  if (!Array.isArray(entries)) return;
  let total = 0;
  for (const e of entries) {
    if (!e || !Number.isInteger(e.round) || e.round < 1 || e.round > 6 || !Number.isFinite(e.vp) || e.vp < 0) return;
    total += e.vp;
  }
  if (total >= 60) return { playerId: first[0], total };
}
