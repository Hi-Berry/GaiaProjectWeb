/**
 * [ai2 실전 2026-10-14] 새 AI(정책·가치망 + PUCT 탐색)를 실게임 봇 좌석의 '메인 액션' 결정에 쓴다.
 *
 * 켜는 법: server/ai/liveExperiment.json = { "name": "ai2", "flags": { "ai2": true } }
 *   → 사람 방장이 추가하는 봇이 게임 안에서 새 AI / 기존 봇으로 번갈아 배정되고(players[pid].liveVariant),
 *     liveAbReport.mjs로 같은 게임 안 쌍비교. 파일을 비우면 즉시 꺼진다(봇 추가 시점 기준).
 * 범위: 메인 액션(턴 시작, 본인 보류 없음)만. 기술 타일 등 보류 선택·리치·셋업·메인 후 처리는 기존 봇 그대로
 *   (보류 선택을 신경망에 맡기면 판당 −11~12점 — RESULTS.md).
 * 안전: 라이브 상태는 절대 건드리지 않는다(prepareHeadless 복제본에서만 탐색). 실패·시간 초과·예외면 null →
 *   호출부가 기존 봇으로 폴백. 모델은 처음 쓸 때 한 번 불러온다.
 * 설정(환경변수): AI2_MODEL(정책, 기본 server/ai2/models/ai2_v4h10e.onnx) · AI2_VALUE_MODEL(가치, 기본 ai2_vnet3.onnx, none=끔) · AI2_SIMS(400) · AI2_MAX_MS(30000) — 2026-10-22 160회·8초 → 400회·15초, 2026-11-01 상한 30초(사용자 요청: Render는 이 맥보다 ~10배 느려 15초에 탐색 ~100회. 빠른 서버는 400회를 상한 전에 끝내 영향 없음)
 */
import * as path from 'path';
import { BotAction } from '../ai/bot';
import { ServerGameState } from '../gameState';
import { getPlayerFlag } from '../ai/variant';
import { prepareHeadless } from './headlessDriver';
import { generateMoves, generatePendingOptions } from './moveGen';
import { puctPolicy, newPuctStats, fedMemo, SearchReport } from './puct';
import { rolloutSelect, ROLLOUT_DEFAULTS } from './rollout';
import { FederationPlanner } from '../ai/federationPlanner';
import { OnnxNet } from './onnxNet';

let net: OnnxNet | null = null;
let valueNet: OnnxNet | null = null;
let netFailed = false;
const getNet = (): OnnxNet | null => {
	if (netFailed) return null;
	if (!net) net = new OnnxNet(path.resolve(process.cwd(), process.env.AI2_MODEL || 'server/ai2/models/ai2_v4h10e.onnx'));
	return net;
};
/** [2026-10-20] 가치 전용 모델(신경망이 이어 둔 8회 굴림 평균 목표) — v4h6 정책과 함께 144판 +8.4±2.5(v4h6 단독 대비). AI2_VALUE_MODEL=none 이면 끔. */
const getValueNet = (): OnnxNet | null => {
	const p = process.env.AI2_VALUE_MODEL ?? 'server/ai2/models/ai2_vnet3.onnx';
	if (p === 'none') return null;
	if (!valueNet) valueNet = new OnnxNet(path.resolve(process.cwd(), p));
	return valueNet;
};

/** [2027-01-01] 굴려서 고르기(rollout.ts) — 기본 켬(사용자 승인 2027-01-01), AI2_ROLLOUT=0 이면 끔(탐색만 400회). AI2_ROLL_MODELS = 번갈아 이어 둘 정책 모델(쉼표). AI2_ROLL_SIMS = 굴리기 전 탐색 횟수(100). */
let rollNets: OnnxNet[] | null = null;
const getRollNets = (): OnnxNet[] | null => {
	if (process.env.AI2_ROLLOUT === '0') return null;
	return rollNets ??= (process.env.AI2_ROLL_MODELS || ['v4h10e', 'v4h15e', 'v4h14e', 'v4h13r'].map(m => `server/ai2/models/ai2_${m}.onnx`).join(',')).split(',').filter(Boolean).map(m => new OnnxNet(path.resolve(process.cwd(), m.trim())));
};

/** 이 좌석이 새 AI 좌석인가(실험 플래그 — 재시작 뒤엔 저장된 liveVariant로 복원) */
export function isAi2Seat(game: ServerGameState, pid: string): boolean {
	if (getPlayerFlag(pid, 'ai2', false)) return true;
	return !!(game.players[pid] as any)?.liveVariant?.flags?.ai2;
}

/** 새 AI가 결정할 수 있는 시점인가: 메인 단계·내 차례·메인 액션 전·본인 보류 없음·미응답 리치 없음 */
function decidable(game: ServerGameState, pid: string): boolean {
	if (game.currentPhase !== 'main' || game.turnOrder[game.currentPlayerIndex] !== pid || game.hasDoneMainAction) return false;
	if (game.players[pid]?.hasPassed) return false;
	const g: any = game;
	if (Object.keys(g).some(k => /^pending/.test(k) && g[k] && (g[k].playerId === pid))) return false;
	// [2026-11-15] 메인 전 테라포밍 스텝(우주 거인 +2 등)은 신경망이 이어서 광산을 고른다 — 전엔 기존 봇에 넘겨 스텝을 버리고 패스하기도 했다.
	//   메인 뒤 남은 스텝은 그대로 기존 봇 보류 처리.
	if (((game.players[pid] as any)?.pendingTerraformSteps ?? 0) > 0 && game.hasDoneMainAction) return false;
	if ((game.pendingPowerOffers ?? []).some(o => !o.responded)) return false;
	return !generatePendingOptions(game, pid);
}

export interface Ai2LiveResult { action: BotAction | null; ms: number; sims: number; options: number; reason?: string; rolls?: number; rollChanged?: boolean }

/** 메인 액션 결정. action=null이면 호출부가 기존 봇으로 폴백. */
/** maxMs: 이번 결정의 탐색 시간 상한(botHandler가 턴 예산에서 계산). 없으면 AI2_MAX_MS(30초). */
export async function ai2LiveDecide(game: ServerGameState, pid: string, excludeKeys: string[] = [], maxMs?: number): Promise<Ai2LiveResult> {
	const t0 = Date.now();
	try {
		if (!decidable(game, pid)) return { action: null, ms: 0, sims: 0, options: 0, reason: 'not-decidable' };
		const n = getNet();
		if (!n) return { action: null, ms: 0, sims: 0, options: 0, reason: 'no-model' };
		const vn = getValueNet();
		try { await n.ready(); if (vn) await vn.ready(); } catch (e) { netFailed = true; return { action: null, ms: Date.now() - t0, sims: 0, options: 0, reason: `model-load: ${(e as Error).message}` }; }
		const g = prepareHeadless(game);
		// 탐색 안에서 나 말고는 전부 기존 봇 빠른 경로로 모델링 — 사람 좌석의 리치·보류도 봇처럼 자동 처리되게
		g.botPlayerIds = g.turnOrder.filter(id => id !== pid);
		// [2026-11-09] 서버가 이미 거부한 수(botHandler failRepick 목록 — 키 = type|params JSON, preActions 제외)는 빼고 고른다.
		//   전엔 신경망 경로가 이 목록을 안 봐 같은 수를 반복(한 번에 최대 30초 × 4회)하다 라운드를 통째로 잃었다.
		const ex = new Set(excludeKeys);
		const options = generateMoves(g, pid).filter(m => !ex.has(`${m.type}|${JSON.stringify(m.params ?? {})}`));
		// 스텝이 남았는데 지을 광산이 하나도 없으면 기존 봇(스텝 포기 처리 포함)에 맡긴다
		if (((g.players[pid] as any)?.pendingTerraformSteps ?? 0) > 0 && !options.some(m => m.type === 'build_mine')) return { action: null, ms: Date.now() - t0, sims: 0, options: 0, reason: 'steps-no-mine' };
		if (!options.length) return { action: null, ms: Date.now() - t0, sims: 0, options: 0, reason: 'no-options' };
		const st = newPuctStats();
		// [2026-11-23 실험] AI2_OPP_HUMAN=1: 탐색 안에서 사람 좌석의 메인 결정을 기존 봇 대신 정책망(사람 흉내) 최고 확률 수로 예측. 기본 끔.
		const humanSeats = new Set(game.turnOrder.filter(id => id !== pid && !(game.botPlayerIds ?? []).includes(id)));
		const opp = process.env.AI2_OPP_HUMAN === '1' && humanSeats.size ? { net: n, seats: humanSeats } : undefined;
		const cap = maxMs ?? Number(process.env.AI2_MAX_MS || 30000);
		let rn = getRollNets(); let rep: Parameters<SearchReport>[0] | null = null;
		if (rn) { try { for (const x of rn) await x.ready(); } catch { rn = null; } } // 굴림 모델이 없으면 탐색만
		const policy = puctPolicy(n, st, { sims: rn ? Number(process.env.AI2_ROLL_SIMS || 100) : Number(process.env.AI2_SIMS || 400), maxMs: rn ? Math.floor(cap * 0.45) : cap, onSearch: rn ? x => { rep = x; } : undefined, valueNet: vn ?? undefined, earlyStop: process.env.AI2_EARLY_STOP !== '0', opp });
		const action = await policy(g, { kind: 'main', playerId: pid, options });
		const report = rep as Parameters<SearchReport>[0] | null;
		if (rn && action && report) {
			// 탐색에 쓰고 남은 시간(상한의 95%까지)으로 굴린다. 실패해도 탐색이 고른 수는 그대로 쓴다.
			const prev = FederationPlanner.memo; FederationPlanner.memo = fedMemo;
			try {
				g.botPlayerIds = [...g.turnOrder];
				const x = await rolloutSelect(g, report, rn, vn, { ...ROLLOUT_DEFAULTS, horizon: vn ? ROLLOUT_DEFAULTS.horizon : 0 }, t0 + cap * 0.95);
				if (x) return { action: x.move, ms: Date.now() - t0, sims: st.sims, options: options.length, rolls: x.rollouts, rollChanged: x.changed };
			} catch (e) { console.error('[AI2] 굴림 실패 — 탐색 선택 사용:', (e as Error).message); } finally { FederationPlanner.memo = prev; }
			return { action, ms: Date.now() - t0, sims: st.sims, options: options.length, rolls: 0 };
		}
		return { action, ms: Date.now() - t0, sims: st.sims, options: options.length, reason: action ? undefined : 'no-pick' };
	} catch (e) {
		return { action: null, ms: Date.now() - t0, sims: 0, options: 0, reason: `error: ${(e as Error).message}` };
	}
}
