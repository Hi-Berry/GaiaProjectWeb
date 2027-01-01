/**
 * [ai2 2027-01-01] 짧은 굴림 시험(오프라인) — 어디서 끊고 가치망으로 마감해야 '시간당' 후보 구분이 가장 좋은가.
 *  표본 국면에서 PUCT 상위 4수마다: 정답 = 모델 4개 × T회 끝까지 굴린 평균. 시험 = 독립 굴림 E회에서 지점별(내 결정 n번 뒤·라운드 끝)
 *  가치망 예측과 그때까지 걸린 시간을 한 굴림 안에서 모두 기록. 행: {sg, kid, visits, truth[], est:[{지점:[vnet3, 추가 가치망, ms]}]}
 */
import * as fs from 'fs';
import * as path from 'path';
import { StateCloner } from '../server/ai/stateCloner';
import { FederationPlanner } from '../server/ai/federationPlanner';
import { prepareHeadless, runToEnd, botFastPolicy, Policy } from '../server/ai2/headlessDriver';
import { greedyPolicy, newSearchStats } from '../server/ai2/ai2Policy';
import { tryApply } from '../server/ai2/moveGen';
import { OnnxNet } from '../server/ai2/onnxNet';
import { puctPolicy, newPuctStats } from '../server/ai2/puct';
import { ServerGameState } from '../server/gameState';

const args = process.argv.slice(2); const opt = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const shard = Number(opt('--shard', '0')), minutes = Number(opt('--minutes', '40')), T = Number(opt('--truth', '20')), E = Number(opt('--est', '8')), every = Number(opt('--every', '12'));
const nets = opt('--models', '').split(',').map(m => new OnnxNet(m)), vals = opt('--values', '').split(',').map(m => new OnnxNet(m));
const gst = newSearchStats(), EPS = 0.05;
type Hook = (g: ServerGameState, pid: string) => Promise<void>;
const pol = (net: OnnxNet, eps: number, hook?: Hook): Policy => { const gr = greedyPolicy(net as any, gst); return async (g, d) => {
	if (!d.options || d.kind !== 'main' || g.currentPhase !== 'main') return botFastPolicy(g, d);
	if (hook) await hook(g, d.playerId);
	if (Math.random() < eps) { const o = d.options.filter(m => m.type !== 'pass_round'); if (o.length) return o[Math.floor(Math.random() * o.length)]; }
	return gr(g, d);
}; };
const run = async (s: ServerGameState, seat: string, i: number, hook?: Hook) => {
	const c = prepareHeadless(s); const r = await runToEnd(c, pol(nets[i % nets.length], EPS, hook), { botParity: true, maxSteps: 4000, ai2Seats: new Set(c.turnOrder) });
	if (!r.ended) return null; const sc = r.scores as Record<string, number>; const o = Object.keys(sc).filter(k => k !== seat).map(k => sc[k]);
	return Math.round((sc[seat] - o.reduce((a, b) => a + b, 0) / o.length) * 100) / 100;
};
(async () => {
	const dir = path.join(process.cwd(), 'logs', 'round-start'); const starts: string[] = JSON.parse(fs.readFileSync(opt('--starts', ''), 'utf8'));
	const files = starts.filter(s => fs.existsSync(path.join(dir, `${s}_r1.json`))).sort(); const out = opt('--out', ''); const t0 = Date.now(); let n = 0;
	const left = () => (Date.now() - t0) / 60000 < minutes;
	for (let k = shard; left(); k += 7) {
		const g = prepareHeadless(JSON.parse(fs.readFileSync(path.join(dir, `${files[k % files.length]}_r1.json`), 'utf8')));
		const picks: { s: ServerGameState; pid: string; options: any[] }[] = []; const base = pol(nets[k % nets.length], 0.1);
		await runToEnd(g, async (gm, d) => { if (d.kind === 'main' && gm.currentPhase === 'main' && (d.options?.length ?? 0) > 1 && Math.random() < 1 / every) picks.push({ s: StateCloner.cloneGameStateForSimulation(gm), pid: d.playerId, options: d.options! }); return base(gm, d); }, { botParity: true, ai2Seats: new Set(g.turnOrder) });
		picks.sort(() => Math.random() - 0.5);
		for (const p of picks) {
			if (!left()) break;
			const root = prepareHeadless(p.s); root.botPlayerIds = root.turnOrder.filter(id => id !== p.pid); let rep: any = null;
			await puctPolicy(nets[0], newPuctStats(), { sims: 160, valueNet: vals[0], onSearch: r => { rep = r; } })(root, { kind: 'main', playerId: p.pid, options: p.options } as any);
			if (!rep) continue; const tot = rep.visits.reduce((a: number, b: number) => a + b, 0);
			const idx = rep.visits.map((_: any, i: number) => i).filter((i: number) => rep.visits[i] >= 0.05 * tot && rep.visits[i] > 0).sort((a: number, b: number) => rep.visits[b] - rep.visits[a]).slice(0, 4);
			if (idx.length < 2) continue;
			FederationPlanner.memo = new Map(); const rows: any[] = []; const r0 = p.s.roundNumber ?? 1;
			for (const i of idx) {
				const s = await tryApply(root, p.pid, rep.moves[i]); if (!s) continue;
				const truth: (number | null)[] = [], est: any[] = [];
				for (let j = 0; j < T; j++) truth.push(await run(s, p.pid, j));
				for (let j = 0; j < E; j++) {
					const cp: Record<string, number[]> = {}; let c = 0, over = 0; const t = Date.now();
					const fin = await run(s, p.pid, j, async (gm, pid) => {
						if (pid !== p.pid) return; c++; const r = gm.roundNumber ?? 1;
						const want = [c === 1 && 'd1', c === 3 && 'd3', c === 6 && 'd6', r > r0 && !cp.r1 && 'r1', r > r0 + 1 && !cp.r2 && 'r2'].filter(Boolean) as string[]; if (!want.length) return;
						const ms = Date.now() - t - over, t1 = Date.now(); const v: number[] = [];
						for (const vn of vals) v.push(Math.round((await vn.evaluate([{ game: gm, pov: pid, moves: [{ type: 'pass_round', params: {} } as any] }]))[0].value * 5000) / 100);
						for (const w of want) cp[w] = [...v, ms]; over += Date.now() - t1;
					});
					if (fin != null) { const ms = Date.now() - t - over; cp.end = [...vals.map(() => fin), ms]; for (const w of ['d1', 'd3', 'd6', 'r1', 'r2']) cp[w] ??= cp.end; est.push(cp); }
				}
				rows.push({ sg: `${shard}_${n}`, start: files[k % files.length], r: r0, v: rep.visits[i], pick: i === rep.pick, truth: truth.filter(x => x != null), est });
			}
			FederationPlanner.memo = null as any;
			if (rows.length > 1) { fs.appendFileSync(out, rows.map(r => JSON.stringify(r)).join('\n') + '\n'); n++; }
		}
	}
	console.log(`완료 ${n}`); process.exit(0);
})();
