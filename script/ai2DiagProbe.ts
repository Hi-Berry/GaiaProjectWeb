/**
 * [2026-11-23 진단] 새 AI가 가이아포머·우주선 액션·기술 액션·우주선 입장·연방을 왜 적게 쓰나.
 *  새 AI 1좌석 vs 기존 봇 3좌석 대국을 돌리며 메인 결정마다: 해당 종류 후보가 있었나(후보 누락?), 정책 사전확률(사람 흉내가 원하나?),
 *  방문 비율·최종 선택(탐색/가치망이 거르나?)을 집계. 전제(가이아포머 보유·빈 트랜스딤 수 등)도 같이 기록.
 *  사용: PORT=5171 npx tsx script/ai2DiagProbe.ts --shard 0 --shards 6 --games 2 > out.jsonl
 */
import * as fs from 'fs';
import * as path from 'path';
import { MCTS } from '../server/ai/mcts';
import { prepareHeadless, runToEnd, botFullPolicy, Policy } from '../server/ai2/headlessDriver';
import { NetClient } from '../server/ai2/netClient';
import { puctPolicy, newPuctStats } from '../server/ai2/puct';

const args = process.argv.slice(2);
const opt = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const shard = Number(opt('--shard', '0')), shards = Number(opt('--shards', '1')), games = Number(opt('--games', '2'));
MCTS.setBotOnlyCap(200);
const cat = (t: string) => ({ place_gaiaformer: 'gaia', use_ship_action: 'shipAct', use_tech_action: 'techAct', enter_spaceship: 'enterShip', form_federation: 'fed', take_twilight_artifact: 'artifact', advance_research: 'research', build_mine: 'mine', upgrade_structure: 'upgrade', use_power_action: 'power', pass_round: 'pass' } as Record<string, string>)[t] ?? 'other';
const CATS = ['gaia', 'shipAct', 'techAct', 'enterShip', 'fed', 'artifact'];

(async () => {
	const net = new NetClient('data/ai2/model_v4h10e.pt');
	const valueNet = new NetClient('data/ai2/model_vnet3.pt');
	const rec: any[] = [];
	const ai2 = puctPolicy(net, newPuctStats(), { sims: 160, valueNet, onSearch: ({ game, seat, moves, visits, pick, priors }) => {
		const p: any = game.players[seat]; const tot = visits.reduce((a, b) => a + b, 0) || 1;
		const row: any = { r: game.roundNumber, f: p.faction, pick: cat(moves[pick].type as string), pickType: moves[pick].type, n: moves.length, gf: p.gaiaformers ?? 0, gaiaLv: p.research?.gaiaProject ?? 0,
			freeTransdim: game.map.filter(t => t.type === 'transdim' && !t.ownerId && !t.hasGaiaformer).length, entered: (p.spaceshipsEntered ?? []).length, qic: p.qic, techTiles: (p.techTiles ?? []).length };
		const topIdx = priors!.indexOf(Math.max(...priors!));
		row.top = cat(moves[topIdx].type as string);
		for (const c of CATS) {
			const idx = moves.map((m, i) => (cat(m.type as string) === c ? i : -1)).filter(i => i >= 0);
			if (!idx.length) continue;
			row[c] = { k: idx.length, prior: +idx.reduce((a, i) => a + priors![i], 0).toFixed(3), visit: +(idx.reduce((a, i) => a + visits[i], 0) / tot).toFixed(3) };
		}
		rec.push(row);
	} });
	const dir = path.join(process.cwd(), 'logs', 'round-start');
	const only = new Set<string>(JSON.parse(fs.readFileSync('data/ai2/model_v1.val_starts.json', 'utf8')));
	const files = fs.readdirSync(dir).filter(f => f.endsWith('_r1.json') && only.has(f.replace('_r1.json', ''))).sort().filter((_, i) => i % shards === shard).slice(0, games);
	for (const [gi, f] of files.entries()) {
		const g = prepareHeadless(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
		const seat = g.turnOrder[(gi + shard) % g.turnOrder.length];
		const seats = new Set([seat]);
		const policy: Policy = async (game, d) => (seats.has(d.playerId) ? ai2(game, d) : botFullPolicy(game, d));
		rec.length = 0;
		const r = await runToEnd(g, policy, { botParity: true, ai2Seats: seats });
		for (const x of rec) fs.writeSync(1, JSON.stringify({ diag: true, start: f, ...x }) + '\n');
		fs.writeSync(1, JSON.stringify({ final: true, start: f, seat, score: r.scores[seat], faction: (g.players[seat] as any).faction }) + '\n');
	}
	net.close(); valueNet.close(); process.exit(0);
})();
