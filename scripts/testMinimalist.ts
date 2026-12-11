import assert from 'node:assert/strict';
import { countTurns, minimalistWinners } from '../shared/turnCount';

type Game = Parameters<typeof minimalistWinners>[0];
const L = (round: number, playerId: string, action: string, details = '', rolledBack = false) => ({ round, playerId, action, details, rolledBack });

// 한 턴에 딸린 기록은 묶고, 혼자 남아 연속으로 둔 턴은 나눈다
const log = [
  L(1, 'A', 'Power Action', '+2 Terraform steps (5P)'), L(1, 'A', 'Built Mine', 'on ice'),          // 1턴
  L(1, 'B', 'Received Power', ''), L(1, 'B', 'Free Actions', '1P → 1C'),                           // 턴 아님
  L(1, 'B', 'Upgraded to Research Lab'), L(1, 'B', 'Gained Tech Tile'),                             // 1턴
  L(1, 'A', 'Federation'), L(1, 'A', 'Federation Reward', '+7VP +2O'),                              // 1턴
  L(1, 'A', 'Upgraded to Trading Station'),                                                         // 혼자 남아 연속: 1턴
  L(1, 'A', 'Built Mine on Proto'), L(1, 'A', 'Built Mine'),                                        // 1턴
  L(1, 'A', 'Built Mine', 'on gaia', true),                                                         // 롤백: 제외
  L(1, 'A', 'Selected Bonus'),                                                                      // 패스: 1턴
  L(1, 'B', 'Selected Bonus'),
];
assert.deepEqual(countTurns(log), { A: 5, B: 2 });

function game(turnsA: number, extra: Partial<Game> = {}) {
  const players = Object.fromEntries(['A', 'B', 'C', 'D'].map((n, i) => [n, { name: n, score: 200 - i }]));
  const gameLog = Array.from({ length: turnsA }, () => [L(1, 'A', 'Upgraded to Trading Station'), L(1, 'B', 'Upgraded to Trading Station')]).flat();
  return { players, roundNumber: 6, gameLog, ...extra } as unknown as Game;
}
assert.deepEqual(minimalistWinners(game(50)), [{ playerId: 'A', turns: 50 }]);
assert.deepEqual(minimalistWinners(game(51)), []);
assert.deepEqual(minimalistWinners(game(40, { roundNumber: 5 } as Partial<Game>)), []);
assert.deepEqual(minimalistWinners(game(40, { friendlyMatch: true } as Partial<Game>)), []);
assert.deepEqual(minimalistWinners(game(40, { botPlayerIds: ['C'] } as Partial<Game>)), []);
assert.deepEqual(minimalistWinners(game(0)), []);
console.log('minimalist ok');
