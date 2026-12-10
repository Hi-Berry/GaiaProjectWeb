import assert from 'node:assert/strict';
import { missionArchitectWinner } from '../shared/missionArchitect';

type Game = Parameters<typeof missionArchitectWinner>[0];
function fixture(total: number) {
  const players = Object.fromEntries(['A', 'B', 'C', 'D'].map((name, i) => [name, {
    name, score: 200 - i, scoreBreakdown: {
      roundMissions: [{ round: 1, vp: 20 }, { round: 6, vp: total - 20 }],
      finalMissions: 36, bonusTilePass: [{ round: 6, vp: 20 }],
    },
  }]));
  return { players, roundNumber: 6 } as unknown as Game;
}

assert.deepEqual(missionArchitectWinner(fixture(60)), { playerId: 'A', total: 60 });
assert.deepEqual(missionArchitectWinner(fixture(68)), { playerId: 'A', total: 68 });
assert.equal(missionArchitectWinner(fixture(59)), undefined);
for (const change of [
  (g: Game) => { g.players.B.score = 200; },
  (g: Game) => { g.players.A.score = 150; g.players.B.scoreBreakdown!.roundMissions = []; },
  (g: Game) => { delete g.players.D; },
  (g: Game) => { g.botPlayerIds = ['D']; },
  (g: Game) => { g.players.D.name = 'AI Bot 1'; },
  (g: Game) => { g.friendlyMatch = true; },
  (g: Game) => { g.roundNumber = 5; },
  (g: Game) => { g.players.D.name = 'a'; },
  (g: Game) => { delete g.players.A.scoreBreakdown; },
  (g: Game) => { g.players.A.scoreBreakdown!.roundMissions[0].round = 7; },
]) {
  const g = fixture(60); change(g); assert.equal(missionArchitectWinner(g), undefined);
}
console.log('미션 설계자: 경계값·단독 우승·대상 경기·과거 기록 검증 통과');
