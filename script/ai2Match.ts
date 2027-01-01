/**
 * [ai2 2026-10-05] 새 AI 1좌석 vs 기존 봇(MCTS) 3좌석 대결 — 헤드리스.
 *  짝 비교: 같은 R1 시작 상태·같은 좌석을 기존 봇이 뒀을 때(data/ai2/selfplay의 전원-봇 대국, 시작당 4판 평균)의
 *  (그 좌석 점수 − 상대 평균)과 새 AI가 뒀을 때의 같은 값을 비교 → Δ = 새 AI − 기존 봇.
 *  사용: PORT=5151 npx tsx script/ai2Match.ts --mode greedy|search --shard 0 --shards 6 --mcts 200 --model data/ai2/model_v0.pt
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { MCTS } from '../server/ai/mcts';
import { prepareHeadless, runToEnd, botFullPolicy, Policy } from '../server/ai2/headlessDriver';
import { NetClient } from '../server/ai2/netClient';
import { greedyPolicy, searchPolicy, newSearchStats } from '../server/ai2/ai2Policy';
import { puctPolicy, newPuctStats } from '../server/ai2/puct';
import { oracle, newOracleStats } from './ai2Oracle';

const args = process.argv.slice(2);
const opt = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const mode = opt('--mode', 'greedy'), shard = Number(opt('--shard', '0')), shards = Number(opt('--shards', '1'));
MCTS.setBotOnlyCap(Number(opt('--mcts', '200')));
const out = (s: string) => fs.writeSync(1, s + '\n');

// 기준선: 전원-봇 대국에서 (시작, 좌석 pid)별 (점수 − 상대 평균) 평균
const base = new Map<string, number[]>();
for (const fn of fs.readdirSync('data/ai2/selfplay').filter(f => f.endsWith('.jsonl.gz'))) {
	for (const line of zlib.gunzipSync(fs.readFileSync(path.join('data/ai2/selfplay', fn))).toString().split('\n')) {
		if (!line.includes('"final"')) continue;
		const o = JSON.parse(line); if (!o.ended) continue;
		const start = o.g.split('#')[0];
		for (const [pid, sc] of Object.entries<number>(o.scores)) {
			const others = Object.entries<number>(o.scores).filter(([k]) => k !== pid).map(([, v]) => v);
			const k = `${start}|${pid}`; (base.get(k) ?? base.set(k, []).get(k)!).push(sc - others.reduce((a, b) => a + b, 0) / others.length);
		}
	}
}

(async () => {
	const net = new NetClient(opt('--model', 'data/ai2/model_v0.pt'));
	const valueNet = args.includes('--valueModel') ? new NetClient(opt('--valueModel', '')) : undefined; // [2026-10-19] 가치 전용 모델
	const st = newSearchStats();
	const pst = newPuctStats();
	// [2027-01-01] --oracle a.onnx,b.onnx,…: 탐색 상위 후보를 여러 모델로 끝까지 굴려 고르는 상한 시험(측정 전용)
	const ost = newOracleStats();
	const orc = args.includes('--oracle') ? oracle(opt('--oracle', '').split(',').filter(Boolean), ost, { k: Number(opt('--oracleK', '4')), n: Number(opt('--oracleN', '8')), minShare: 0.05, eps: 0.05, horizon: Number(opt('--oracleH', '0')), valueModel: opt('--oracleValue', 'server/ai2/models/ai2_vnet3.onnx'), lam: Number(opt('--oracleLam', '0')) }) : null;
	const ai2Base = mode === 'puct' ? puctPolicy(net, pst, { sims: Number(opt('--sims', '48')), cpuct: Number(opt('--cpuct', '1.5')), maxChildren: Number(opt('--maxc', '12')), pendingNet: args.includes('--pendingNet'), pendingValue: args.includes('--pendingValue'), valueNet, onSearch: orc?.onSearch, pendingSearch: args.includes('--pendingSearch') ? { sims: Number(opt('--pendingSims', opt('--sims', '48'))), k: Number(opt('--pendingK', '6')) } : undefined })
		: mode === 'search' ? searchPolicy(net, st, { k: Number(opt('--k', '5')), conf: Number(opt('--conf', '0.7')) }) : greedyPolicy(net, st);
	const ai2 = orc ? orc.wrap(ai2Base) : ai2Base;
	// [2026-11-23] --proxy: 한 좌석을 '사람 대역'(정책망 사람 흉내 + PUCT --proxySims회, 가치망)으로 — 실전 1사람+봇 테이블 근사.
	//   --oppHuman: 새 AI가 탐색 안에서 그 대역 좌석을 기존 봇 대신 정책망 최고 확률 수로 예측.
	const useProxy = args.includes('--proxy');
	const proxyPst = newPuctStats();
	const proxyPol = useProxy ? puctPolicy(net, proxyPst, { sims: Number(opt('--proxySims', '100')), cpuct: 1.5, maxChildren: 12, valueNet, seed: 7 }) : null;
	const oppSeats = new Set<string>();
	const oppModel = args.includes('--oppHuman') ? { net, seats: oppSeats, calls: 0 } : undefined;
	const ai2Opp = mode === 'puct' && oppModel ? puctPolicy(net, pst, { sims: Number(opt('--sims', '48')), cpuct: Number(opt('--cpuct', '1.5')), maxChildren: Number(opt('--maxc', '12')), pendingNet: args.includes('--pendingNet'), pendingValue: args.includes('--pendingValue'), valueNet, opp: oppModel }) : ai2;
	const dir = path.join(process.cwd(), 'logs', 'round-start');
	// --starts <json>: 이 시작 상태들만(학습 검증용으로 떼어 둔 것 — 학습에 쓴 판으로 대결하면 새 AI에 유리)
	const only = args.includes('--starts') ? new Set<string>(JSON.parse(fs.readFileSync(opt('--starts', ''), 'utf8'))) : null;
	const files = fs.readdirSync(dir).filter(f => f.endsWith('_r1.json') && (!only || only.has(f.replace('_r1.json', '')))).sort().filter((_, i) => i % shards === shard);
	const t0 = Date.now();
	for (const [gi, f] of files.entries()) {
		const start = f.replace('_r1.json', '');
		const snap = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
		const g = prepareHeadless(snap);
		const seat = g.turnOrder[(gi + shard + Number(opt('--seatOffset', '0'))) % g.turnOrder.length]; // 좌석 회전(--seatOffset으로 같은 시작의 다른 좌석)
		const proxySeat = useProxy ? g.turnOrder[(g.turnOrder.indexOf(seat) + 2) % g.turnOrder.length] : '';
		oppSeats.clear(); if (proxySeat) oppSeats.add(proxySeat);
		const seats = new Set([seat, ...(proxySeat ? [proxySeat] : [])]);
		// [2026-10-17] 좌석별 라운드 메인 액션 수·패스 순서(사람 게임 분석 realGameGap과 비교용). 헤드리스는 게임 로그를 비우므로 정책에서 센다.
		const acts: Record<string, number[]> = {}; const passOrd: Record<string, number[]> = {}; const passCnt: number[] = [];
		// [2026-10-17 사용자 관찰: 돈이 없을 때 파워를 아껴 7크레딧으로 순환시키지 못함] 패스 시 자원 · 파워 액션 선택과 그 직전 자원
		const passRes: Record<string, any[]> = {}; const pwActs: Record<string, any[]> = {};
		const FREE = new Set(['convert_resource', 'burn_power', 'end_turn', 'respond_power_offer', 'taklons_burn_brain', 'bal_tak_gaiaformer_to_qic']);
		const policy: Policy = async (game, d) => {
			const a = await (d.playerId === seat ? ai2Opp(game, d) : d.playerId === proxySeat ? proxyPol!(game, d) : botFullPolicy(game, d));
			if (process.env.AI2_DEBUG_FED) { // [진단] 새 AI 좌석의 연방 수 변화와 직전 수
				const g2: any = game; g2._dbgFed ??= {}; g2._dbgLast ??= {};
				for (const id of game.turnOrder) { const fc = ((game.players[id] as any).federations ?? []).length; if (fc !== (g2._dbgFed[id] ?? 0)) { fs.writeSync(2, `[fed] R${game.roundNumber} ${(game.players[id] as any).faction} 연방 ${g2._dbgFed[id] ?? 0}→${fc} 그 좌석 직전 수: ${g2._dbgLast[id]}\n`); g2._dbgFed[id] = fc; } }
				if (a) g2._dbgLast[d.playerId] = `${d.kind} ${a.type} ${JSON.stringify(a.params).slice(0, 140)}`;
			}
			const r = game.roundNumber ?? 0;
			if (a && d.kind === 'main' && game.currentPhase === 'main' && r >= 1) {
				const p: any = game.players[d.playerId];
				if (a.type === 'pass_round') (passRes[d.playerId] ??= [])[r] = { c: p.credits, o: p.ore, k: p.knowledge, q: p.qic, p3: p.power3 };
				if (a.type === 'use_power_action') (pwActs[d.playerId] ??= []).push({ r, id: (a.params as any)?.actionId, c: p.credits, o: p.ore });
			}
			if (a && d.kind === 'main' && game.currentPhase === 'main' && r >= 1 && !FREE.has(a.type as string)) {
				(acts[d.playerId] ??= [0, 0, 0, 0, 0, 0, 0])[r]++;
				if (a.type === 'pass_round') { passCnt[r] = (passCnt[r] ?? 0) + 1; (passOrd[d.playerId] ??= [])[r] = passCnt[r]; }
			}
			return a;
		};
		const r = await runToEnd(g, policy, { botParity: true, ai2Seats: seats });
		const sc = r.scores as Record<string, number>;
		const others = Object.entries(sc).filter(([k]) => k !== seat).map(([, v]) => v);
		const proxy = proxySeat ? { seat: proxySeat, score: sc[proxySeat], faction: (g.players[proxySeat] as any).faction } : undefined;
		const margin = sc[seat] - others.reduce((a, b) => a + b, 0) / others.length;
		const b = base.get(`${start}|${seat}`) ?? [];
		const bm = b.length ? b.reduce((x, y) => x + y, 0) / b.length : NaN;
		const rank = 1 + others.filter(v => v > sc[seat]).length;
		const sumVp = (v: any) => Array.isArray(v) ? v.reduce((t, x) => t + (x?.vp ?? 0), 0) : (typeof v === 'number' ? v : 0);
		const seatStats = Object.fromEntries(g.turnOrder.map(id => {
			const p: any = g.players[id];
			const bd = Object.fromEntries(Object.entries(p.scoreBreakdown ?? {}).filter(([k]) => k !== 'finalMissionDetails').map(([k, v]) => [k, sumVp(v)]));
			return [id, { score: p.score, bd, tiles: p.techTiles ?? [], feds: (p.federations ?? []).length, res: Object.values(p.research ?? {}).reduce((t: number, x: any) => t + x, 0), acts: acts[id] ?? [], pass: passOrd[id] ?? [], passRes: passRes[id] ?? [], pw: pwActs[id] ?? [] }];
		}));
		out(JSON.stringify({ result: true, mode, start, seat, ended: r.ended, stuck: r.stuck, ai2: sc[seat], others, margin, baseMargin: bm, delta: margin - bm, rank, faction: (g.players[seat] as any).faction, proxy, oppCalls: oppModel?.calls, seatStats }));
		out(`[${mode} s${shard}] ${start} ${(g.players[seat] as any).faction} ai2=${sc[seat]} 상대=${others.join('/')} margin ${margin.toFixed(1)} vs 봇기준 ${bm.toFixed(1)} → Δ ${(margin - bm).toFixed(1)} · 순위 ${rank} · ${((Date.now() - t0) / 1000).toFixed(0)}s · 탐색 ${st.searched}/${st.decisions} 바꿈 ${st.changedFromTop}${mode === 'puct' ? ` · puct 결정 ${pst.decisions} 시뮬 ${pst.sims} 전개 ${pst.expansions} 불법 ${pst.illegal} 깊이 ${pst.depthMax} 바꿈 ${pst.changedFromTop} 보류탐색 ${pst.pendingSearches ?? 0}/바꿈 ${pst.pendingChanged ?? 0} ${(pst.ms / Math.max(1, pst.decisions)).toFixed(0)}ms/결정` : ''}${orc ? ` · 굴림 결정 ${ost.rolled}/${ost.decisions} 회수 ${ost.rollouts} 바꿈 ${ost.changed} 추정이득 ${(ost.gain / Math.max(1, ost.changed)).toFixed(1)} ${(ost.ms / 1000).toFixed(0)}s` : ''}`);
	}
	net.close();
	process.exit(0);
})();
