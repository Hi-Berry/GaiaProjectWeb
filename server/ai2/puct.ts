/**
 * [ai2 2026-10-06] 가치망 PUCT 탐색 — 롤아웃(후보당 ~1초) 대신 가치망 평가(마디당 ~20ms)로 같은 시간에 넓고 깊게 본다.
 *
 * 트리 = 새 AI 좌석의 '메인 결정' 상태들. 간선 = 그 결정의 수(프리액션 포함).
 *   수를 두면 → 상대 차례·자동 처리·보류 선택(기존 봇 선택)을 구동기로 진행해 '내 다음 메인 결정'(또는 게임 끝)에서 멈춘다.
 *   상대는 기존 봇 빠른 경로로 모델링(실제 상대는 MCTS — 근사).
 * 마디 평가 = 가치망 (내 최종 − 상대 평균)/50 예측, 게임 끝이면 실제 값. 선택 = PUCT(정책망 사전확률), 최종 = 최다 방문.
 * 합법성은 펼칠 때 서버 규칙으로 판정(불법 간선은 제거). 분기 폭은 사전확률 상위 maxChildren개로 제한.
 */
import { BotAction, BotLogic } from '../ai/bot';
import { FederationPlanner } from '../ai/federationPlanner';
import { ServerGameState } from '../gameState';
import { step, newStats, botFastPolicy, Decision, Policy, fingerprint } from './headlessDriver';
import { moveKey, tryApply, generateMoves } from './moveGen';
import type { Evaluator } from './onnxNet';

class Stop { constructor(public d: Decision) {} }

/** [2026-11-23] 탐색 안 상대 모델 — 지정 좌석(실전의 사람 좌석)의 메인 결정을 기존 봇 대신 정책망(사람 흉내) 최고 확률 합법 수로 예측. */
export interface OppModel { net: Evaluator; seats: Set<string>; calls?: number }

async function oppGreedy(om: OppModel, g: ServerGameState, pid: string): Promise<BotAction | null> {
	const moves = generateMoves(g, pid);
	if (!moves.length) return null;
	om.calls = (om.calls ?? 0) + 1;
	const [o] = await om.net.evaluate([{ game: g, pov: pid, moves }]);
	const order = moves.map((m, i) => [o.priors[i], m] as const).sort((a, b) => b[0] - a[0]);
	for (const [, m] of order.slice(0, 5)) if (await tryApply(g, pid, m)) return m;
	return null;
}

/** 상대·자동 처리를 진행해 seat의 다음 메인 결정에서 멈춘다. 반환: 결정(선택지 포함) 또는 null(게임 끝/진행 불가). */
export async function advanceToOwnMain(game: ServerGameState, seat: string, maxSteps = 2000, opp?: OppModel): Promise<Decision | null> {
	const stats = newStats(); const seats = new Set([seat]);
	const pol: Policy = async (g, d) => {
		if (d.playerId === seat) {
			if (d.kind === 'main' && d.options) throw new Stop(d);
			// 보류·리치: 기존 봇 선택(선택지에 있으면) — v1이 학습하지 않은 결정
			const bot = await BotLogic.getNextMove(g, d.playerId, true);
			if (bot && d.options?.some(o => moveKey(o) === moveKey(bot))) return bot;
			return d.options?.[0] ?? null;
		}
		if (opp?.seats.has(d.playerId) && d.kind === 'main' && g.currentPhase === 'main' && !g.hasDoneMainAction) {
			const m = await oppGreedy(opp, g, d.playerId);
			if (m) return m;
		}
		return botFastPolicy(g, d);
	};
	let last = '', same = 0;
	for (let i = 0; i < maxSteps; i++) {
		try {
			const r = await step(game, pol, stats, { botParity: true, ai2Seats: seats });
			if (r.done) return null;
		} catch (e) { if (e instanceof Stop) return e.d; throw e; }
		// 진행 없음(같은 지문 반복 — 리치 대기 등 구동기가 못 푸는 상태)이면 끝으로 보고 끊는다(실전 시간 낭비 방지)
		const fp = fingerprint(game);
		if (fp === last) { if (++same >= 20) return null; } else { same = 0; last = fp; }
	}
	return null;
}

const marginOf = (game: ServerGameState, seat: string) => {
	const sc = Object.fromEntries(game.turnOrder.map(id => [id, game.players[id].score ?? 0]));
	const others = Object.entries(sc).filter(([k]) => k !== seat).map(([, v]) => v as number);
	return ((sc[seat] as number) - others.reduce((a, b) => a + b, 0) / Math.max(1, others.length)) / 50;
};

interface Node {
	state: ServerGameState; terminal: boolean; value: number;
	moves: BotAction[]; priors: number[]; N: number[]; W: number[]; child: (Node | null | undefined)[]; // undefined=미전개, null=불법
	visits: number;
}

async function makeNode(net: Evaluator, state: ServerGameState, seat: string, d: Decision | null, valueNet?: Evaluator): Promise<Node> {
	if (!d || !d.options?.length) return { state, terminal: true, value: marginOf(state, seat), moves: [], priors: [], N: [], W: [], child: [], visits: 0 };
	const [o] = await net.evaluate([{ game: state, pov: seat, moves: d.options }]);
	// [2026-10-19] 가치 전용 모델이 있으면 마디 가치는 그쪽(사전확률은 정책 모델)
	const value = valueNet ? (await valueNet.evaluate([{ game: state, pov: seat, moves: [{ type: 'pass_round', params: {} } as BotAction] }]))[0].value : o.value;
	return { state, terminal: false, value, moves: d.options, priors: o.priors, N: d.options.map(() => 0), W: d.options.map(() => 0), child: d.options.map(() => undefined), visits: 0 };
}

export interface PuctStats { decisions: number; sims: number; expansions: number; illegal: number; ms: number; changedFromTop: number; depthMax: number; earlyStops?: number; pendingSearches?: number; pendingChanged?: number }
const PENDING_SEARCH_KEYS = ['techTile', 'advTechCover', 'shipTechTrack', 'advTechTrack'];
export const newPuctStats = (): PuctStats => ({ decisions: 0, sims: 0, expansions: 0, illegal: 0, ms: 0, changedFromTop: 0, depthMax: 0 });

/** 탐색 결과 보고(자기 강화 데이터용): 루트 상태·선택지·방문 수·고른 수 */
export type SearchReport = (r: { game: ServerGameState; seat: string; moves: BotAction[]; visits: number[]; pick: number; rootQ: number; rootValue: number; priors?: number[] }) => void;

export function puctPolicy(net: Evaluator, st: PuctStats, opt: { sims?: number; cpuct?: number; maxChildren?: number; onSearch?: SearchReport; sampleUntilRound?: number; seed?: number; pendingNet?: boolean; pendingValue?: boolean; maxMs?: number; lite?: boolean; valueNet?: Evaluator; earlyStop?: boolean; opp?: OppModel; pendingSearch?: { sims?: number; k?: number; keys?: string[] } } = {}): Policy {
	const SIMS = opt.sims ?? 48, CP = opt.cpuct ?? 1.5, MAXC = opt.maxChildren ?? 12;
	let rs = (opt.seed ?? 1) >>> 0 || 1; const rnd = () => ((rs = (rs * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
	return async (game, d) => {
		if (!d.options) return botFastPolicy(game, d);
		if (d.kind === 'pending' && opt.pendingNet && d.options.length > 1) {
			// [2026-10-13] 보류 선택(기술 타일·트랙·고급 타일 덮기·트왈 보상 등)은 정책망 최고 확률 수 — 사람 선택으로 학습한 결정.
			//   불법이면 다음 확률 순(구동기가 받는 것). 탐색 안의 보류는 여전히 기존 봇(속도).
			const [o] = await net.evaluate([{ game, pov: d.playerId, moves: d.options }]);
			const order = d.options.map((m, i) => [o.priors[i], m] as const).sort((a, b) => b[0] - a[0]);
			for (const [, m] of order) if (await tryApply(game, d.playerId, m)) return m;
		}
		if (d.kind === 'pending' && opt.pendingValue && d.options.length > 1) {
			// [2026-10-14] 보류 선택을 가치망으로: 선택지마다 적용해 본 상태의 가치(내 최종 − 상대 평균 예측)가 가장 큰 것.
			//   정책망 확률만으로 고르면 −11점(사람 흉내 정확도 29%) — 결과 상태를 평가하는 기존 봇 방식에 가깝게.
			const applied: { m: BotAction; s: ServerGameState }[] = [];
			for (const m of d.options) { const s2 = await tryApply(game, d.playerId, m); if (s2) applied.push({ m, s: s2 }); }
			if (applied.length > 1) {
				const outs = await (opt.valueNet ?? net).evaluate(applied.map(a => ({ game: a.s, pov: d.playerId, moves: [{ type: 'pass_round', params: {} } as BotAction] }))); // 가치 전용 모델이 있으면 그쪽(2026-10-22)
				let bi = 0; for (let i = 1; i < outs.length; i++) if (outs[i].value > outs[bi].value) bi = i;
				return applied[bi].m;
			}
			if (applied.length === 1) return applied[0].m;
		}
		if (d.kind === 'pending' && opt.pendingSearch && d.options.length > 1 && (opt.pendingSearch.keys ?? PENDING_SEARCH_KEYS).includes(d.pendingKey ?? '')) {
			// [2026-11-24] 기술 타일·트랙 선택을 탐색으로: 후보(정책 상위 k + 기존 봇 선택)를 루트 간선으로 두고 메인 결정과 같은 PUCT
			//   (적용 → 내 다음 메인 결정까지 진행 → 가치망, 그 아래는 보통 탐색 트리). 실전 사람은 액션 타일·가이아·과학 트랙을 훨씬 많이 고른다.
			const [o] = await net.evaluate([{ game, pov: d.playerId, moves: d.options }]);
			const K = opt.pendingSearch.k ?? 6;
			const idx = d.options.map((_, i) => i).sort((a, b) => o.priors[b] - o.priors[a]).slice(0, K);
			const bot = await BotLogic.getNextMove(game, d.playerId, true);
			const bi = bot ? d.options.findIndex(m => moveKey(m) === moveKey(bot)) : -1;
			if (bi >= 0 && !idx.includes(bi)) idx.push(bi);
			const cands = idx.map(i => d.options![i]);
			const t0 = Date.now(); st.pendingSearches = (st.pendingSearches ?? 0) + 1;
			const prevMemo = FederationPlanner.memo; if (process.env.AI2_FEDMEMO !== '0') FederationPlanner.memo = fedMemo;
			try {
				const pick = await searchMain(game, { ...d, options: cands }, d.playerId, t0, opt.pendingSearch.sims ?? SIMS, true);
				if (pick) { if (bi >= 0 && moveKey(pick) !== moveKey(d.options[bi])) st.pendingChanged = (st.pendingChanged ?? 0) + 1; return pick; }
			} finally { FederationPlanner.memo = prevMemo; }
			if (bi >= 0) return d.options[bi];
		}
		if (d.kind !== 'main') { // 보류·리치는 기존 봇 선택
			const bot = await BotLogic.getNextMove(game, d.playerId, true);
			if (bot && d.options.some(o => moveKey(o) === moveKey(bot))) return bot;
			return d.options[0] ?? null;
		}
		const t0 = Date.now(); st.decisions++;
		const seat = d.playerId;
		// 탐색 동안만 연방 계산 캐시 켬(상대 봇 후보 생성의 68%). 결과는 상태로 결정되므로 같은 키면 같은 값.
		const prevMemo = FederationPlanner.memo; if (process.env.AI2_FEDMEMO !== '0') FederationPlanner.memo = fedMemo;
		try { return await searchMain(game, d, seat, t0); } finally { FederationPlanner.memo = prevMemo; }
	};
	async function searchMain(game: ServerGameState, d: Decision, seat: string, t0: number, sims = SIMS, isPending = false): Promise<BotAction | null> {
		const root = await makeNode(net, game, seat, d, opt.valueNet);
		// 분기 제한: 사전확률 상위 MAXC개만 후보
		const allowed = (n: Node) => { const idx = n.priors.map((p, i) => [p, i] as const).sort((a, b) => b[0] - a[0]).slice(0, MAXC).map(x => x[1]); return new Set(idx); };
		const allowCache = new Map<Node, Set<number>>();
		for (let s = 0; s < sims; s++) {
			if (opt.maxMs && s > 0 && Date.now() - t0 > opt.maxMs) break; // [실전] 시간 상한 — 그때까지의 방문 수로 결정
			// [2026-10-22 조기 종료] 최종 선택 = 최다 방문. 1등과 2등의 방문 차가 남은 시뮬 수보다 크면 끝까지 돌려도 1등이 바뀌지 않는다
			//   → 같은 수를 더 빨리 고른다(결과 동일, 시간만 절약). 뻔한 결정(압도적 후보·후보 소수)에서 크게 줄어든다.
			if (opt.earlyStop !== false && s >= 16) {
				let n1 = 0, n2 = 0;
				for (let i = 0; i < root.N.length; i++) { if (root.child[i] === null) continue; const n = root.N[i]; if (n > n1) { n2 = n1; n1 = n; } else if (n > n2) n2 = n; }
				if (n1 - n2 > sims - s) { st.earlyStops = (st.earlyStops ?? 0) + 1; break; }
			}
			st.sims++;
			const path: [Node, number][] = [];
			let node = root; let leafValue = 0; let depth = 0;
			for (;;) {
				if (node.terminal) { leafValue = node.value; break; }
				const al = allowCache.get(node) ?? allowCache.set(node, allowed(node)).get(node)!;
				let best = -1, bestU = -Infinity;
				const sq = Math.sqrt(node.visits + 1);
				for (const i of Array.from(al)) {
					if (node.child[i] === null) continue;
					const q = node.N[i] ? node.W[i] / node.N[i] : node.value; // 미방문은 부모 가치로(FPU)
					const u = q + CP * node.priors[i] * sq / (1 + node.N[i]);
					if (u > bestU) { bestU = u; best = i; }
				}
				if (best < 0) { leafValue = node.value; break; } // 합법 간선 없음
				path.push([node, best]); depth++;
				if (node.child[best] === undefined) {
					// 펼치기: 수 적용(서버 규칙 검증) → 내 다음 메인 결정까지 진행 → 가치망 평가
					const applied = await tryApply(node.state, seat, node.moves[best]);
					if (!applied) { node.child[best] = null; st.illegal++; path.pop(); depth--; continue; }
					if (opt.lite !== false && process.env.AI2_LITE !== '0') (applied as any).ai2SearchLite = true; // 탐색 안 상대 모델 간소화(bot.ts) — 복제로 자식에 이어짐
					// 탐색 안에선 나 말고 전부 봇 좌석(리치·보류 자동 처리) — 실전 live.ts와 같은 조건. 대결에서 사람 대역 좌석이 있어도 막히지 않게.
					applied.botPlayerIds = applied.turnOrder.filter(id => id !== seat);
					const nd = await advanceToOwnMain(applied, seat, 2000, opt.opp);
					const child = await makeNode(net, applied, seat, nd, opt.valueNet);
					node.child[best] = child; st.expansions++;
					leafValue = child.value; break;
				}
				node = node.child[best]!;
			}
			st.depthMax = Math.max(st.depthMax, depth);
			for (const [n, i] of path) { n.N[i]++; n.W[i] += leafValue; n.visits++; }
			if (path.length === 0 && root.child.every(c => c === null)) break;
		}
		// 최다 방문(동률이면 사전확률). 자가대국 다양성: sampleUntilRound 이하 라운드는 방문 비율로 표본 추출.
		let pick = -1;
		for (let i = 0; i < root.moves.length; i++) {
			if (root.child[i] === null || root.child[i] === undefined) continue;
			if (pick < 0 || root.N[i] > root.N[pick] || (root.N[i] === root.N[pick] && root.priors[i] > root.priors[pick])) pick = i;
		}
		if (pick >= 0 && !isPending && opt.sampleUntilRound && (game.roundNumber ?? 1) <= opt.sampleUntilRound) {
			const tot = root.N.reduce((a, b, i) => a + (root.child[i] ? b : 0), 0);
			let x = rnd() * tot;
			for (let i = 0; i < root.moves.length; i++) { if (!root.child[i]) continue; x -= root.N[i]; if (x <= 0) { pick = i; break; } }
		}
		// 루트 Q = 방문 가중 평균 가치(가치망 단독 예측보다 노이즈가 적은 가치 학습 목표)
		const nSum = root.N.reduce((a, b) => a + b, 0), wSum = root.W.reduce((a, b) => a + b, 0);
		const rootQ = nSum > 0 ? wSum / nSum : root.value;
		if (pick >= 0 && !isPending && opt.onSearch) opt.onSearch({ game, seat, moves: root.moves, visits: root.moves.map((_, i) => (root.child[i] ? root.N[i] : 0)), pick, rootQ, rootValue: root.value, priors: root.priors });
		if (isPending) return pick < 0 ? null : root.moves[pick];
		st.ms += Date.now() - t0;
		if (pick < 0) return null;
		const top = root.priors.indexOf(Math.max(...root.priors));
		if (pick !== top) st.changedFromTop++;
		return root.moves[pick];
	}
}
export const fedMemo = new Map<string, any>();
