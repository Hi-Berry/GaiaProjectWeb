/**
 * [ai2 2027-01-01] 굴려서 고르기 — PUCT가 많이 본 상위 K수를 각각 둔 뒤 여러 정책 모델이 번갈아 이어 둬 평균 마진이 가장 좋은 수를 고른다.
 *   왜: 가치망은 비슷한 후보끼리의 몇 점 차이를 거의 못 가린다(순서 일치 ~55%). 한두 라운드라도 직접 둬 보면 훨씬 잘 가린다.
 *   대결(기준 v4h10e+vnet3 160회, 같은 판 짝): 끝까지 44회 +22.2±5.2(36판), 끝까지 22회 +11.7±4.2(36판),
 *   다음 라운드 끝까지 22회 + 가치망 마감(horizon 2, 탐색 100회) +13.8±3.9(72판).
 *   굴림: 1차로 후보마다 n회, 그중 상위 2수는 n회 더. 모델을 번갈아 쓰는 이유 = 한 모델의 버릇을 상쇄.
 *   deadline이 지나면 모든 후보가 똑같이 끝낸 바퀴까지만 쓰고, 2바퀴도 못 채웠으면 탐색이 고른 수를 그대로 둔다.
 */
import { BotAction } from '../ai/bot';
import { ServerGameState } from '../gameState';
import { prepareHeadless, runToEnd, botFastPolicy, Policy } from './headlessDriver';
import { greedyPolicy, newSearchStats } from './ai2Policy';
import { tryApply } from './moveGen';
import type { Evaluator } from './onnxNet';
import type { SearchReport } from './puct';

export interface RolloutOptions { k: number; n: number; minShare: number; eps: number; horizon: number; lam: number }
export const ROLLOUT_DEFAULTS: RolloutOptions = { k: 4, n: 4, minShare: 0.05, eps: 0.05, horizon: 2, lam: 1 };
export interface RolloutResult { move: BotAction; changed: boolean; rollouts: number; rounds: number; gain: number }

class Cut { constructor(public v: number) {} }
const gst = newSearchStats();
const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;

/** 한 번 굴려 seat의 마진(점). 못 끝내면 null, deadline을 넘기면 'timeout'. */
async function rollOnce(state: ServerGameState, seat: string, net: Evaluator, valueNet: Evaluator | null, r0: number, opt: RolloutOptions, deadline: number): Promise<number | null | 'timeout'> {
	const c = prepareHeadless(state); const greedy = greedyPolicy(net as any, gst);
	const policy: Policy = async (game, d) => {
		if (Date.now() > deadline) throw new Cut(NaN);
		if (!d.options || d.kind !== 'main' || game.currentPhase !== 'main') return botFastPolicy(game, d);
		if (valueNet && opt.horizon > 0 && d.playerId === seat && (game.roundNumber ?? 1) >= r0 + opt.horizon) throw new Cut((await valueNet.evaluate([{ game, pov: seat, moves: [{ type: 'pass_round', params: {} } as BotAction] }]))[0].value * 50);
		if (Math.random() < opt.eps) { const o = d.options.filter(m => m.type !== 'pass_round'); if (o.length) return o[Math.floor(Math.random() * o.length)]; }
		return greedy(game, d);
	};
	let r: Awaited<ReturnType<typeof runToEnd>>;
	try { r = await runToEnd(c, policy, { botParity: true, maxSteps: 4000, ai2Seats: new Set(c.turnOrder) }); }
	catch (e) { if (e instanceof Cut) return Number.isNaN(e.v) ? 'timeout' : e.v; throw e; }
	if (!r.ended) return null;
	const sc = r.scores as Record<string, number>; const o = Object.keys(sc).filter(k => k !== seat).map(k => sc[k]);
	return sc[seat] - mean(o);
}

/** 탐색 결과(rep)의 상위 후보를 굴려 고른다. 굴릴 것이 없거나 시간이 모자라면 null(탐색 선택 유지). */
export async function rolloutSelect(game: ServerGameState, rep: Parameters<SearchReport>[0], nets: Evaluator[], valueNet: Evaluator | null, opt: RolloutOptions, deadline = Infinity): Promise<RolloutResult | null> {
	const tot = rep.visits.reduce((a, b) => a + b, 0);
	const idx = rep.visits.map((_, i) => i).filter(i => rep.visits[i] >= opt.minShare * tot && rep.visits[i] > 0).sort((a, b) => rep.visits[b] - rep.visits[a]).slice(0, opt.k);
	if (idx.length < 2) return null;
	type Kid = { i: number; s: ServerGameState; a: number[]; b: number };
	let kids: Kid[] = [];
	for (const i of idx) { const s = await tryApply(game, rep.seat, rep.moves[i]); if (s) kids.push({ i, s, a: [], b: opt.lam * Math.log(rep.visits[i]) }); }
	if (kids.length < 2) return null;
	const r0 = game.roundNumber ?? 1; let rollouts = 0, rounds = 0, timeUp = false;
	const more = async (from: number, to: number) => {
		for (let j = from; j < to && !timeUp; j++) {
			const got: (number | null)[] = [];
			for (const k of kids) {
				const m = await rollOnce(k.s, rep.seat, nets[j % nets.length], valueNet, r0, opt, deadline);
				if (m === 'timeout') { timeUp = true; break; }
				rollouts++; got.push(m);
			}
			if (timeUp) break; // 덜 돈 바퀴는 버린다(후보마다 굴림 수·모델이 같아야 공평)
			got.forEach((m, x) => { if (m != null) kids[x].a.push(m); }); rounds++;
		}
		kids = kids.filter(k => k.a.length && k.a.length >= rounds / 2).sort((a, b) => mean(b.a) + b.b - mean(a.a) - a.b);
	};
	await more(0, opt.n);
	if (!kids.length || rounds < Math.min(2, opt.n)) return null;
	const all = kids; kids = kids.slice(0, 2);
	if (kids.length > 1 && !timeUp) await more(opt.n, 2 * opt.n);
	if (!kids.length) return null;
	const best = kids[0], own = all.find(k => k.i === rep.pick);
	return { move: rep.moves[best.i], changed: best.i !== rep.pick, rollouts, rounds, gain: own ? mean(best.a) - mean(own.a) : 0 };
}
