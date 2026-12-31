/**
 * [사용자 제보 2026-12-04] 봇이 TF마스 3C로 삽을 산 뒤 소행성에 지어 삽·3C를 버리고 포머를 부쉈다.
 *  서버 가드가 봇을 예외로 둬서 통과 → 예외 제거 + 두 봇 후보 생성기에서 0스텝 칸 제외.
 *  ① 신경망 봇 mineMoves / generateMoves: 삽 1개 들고 있으면 소행성·0스텝 칸 없음, 1스텝 이상 칸은 있음
 *  ② MCTS 봇 findBuildActionsWithPendingSteps·findBuildActions: 0스텝 칸 없음
 *  ③ 서버 executeBuildMine: 봇이어도 소행성 거부(포머·삽 그대로), 1스텝 칸은 성공
 *  ④ 2TF+무료광산(nextMineFreeFromShipTech) 보유 시엔 가드 예외 그대로
 *  ⑤ 지을 곳이 없으면(광석·돈·광산 한도) 신경망 봇이 삽을 사지 않는다(2026-12-31 제보)
 *  ⑥ 사람 란티다도 산 삽을 든 채 기생 광산 금지(광산이 보상인 타일·연방은 예외)
 * 실행: npx tsx script/testPendingStepsZeroStepBot.ts [final_state.json]
 */
import fs from 'fs';
import path from 'path';
import { executeBuildMine, pendingStepsForbidMine, ServerGameState } from '../server/gameState';
import { mineMoves, generateMoves, stepPurchase } from '../server/ai2/moveGen';
import { BotLogic } from '../server/ai/bot';
import { getTerraformStepsForFaction } from '../shared/gameConfig';

const dummyIo = { to: () => ({ emit: () => { /* noop */ } }), emit: () => { /* noop */ } } as any;
const file = process.argv[2] || (() => {
	const fs2 = fs.readdirSync('logs').filter(f => /_final_state\.json$/.test(f)).map(f => path.join('logs', f))
		.map(f => ({ f, t: fs.statSync(f).mtimeMs })).sort((a, b) => b.t - a.t);
	for (const { f } of fs2.slice(0, 80)) {
		try { const g = JSON.parse(fs.readFileSync(f, 'utf8')); if (g.map.some((t: any) => t.type === 'asteroid' && !t.structure)) return f; } catch { /* skip */ }
	}
	throw new Error('no suitable final_state');
})();
const base: ServerGameState = JSON.parse(fs.readFileSync(file, 'utf8'));
const clone = () => JSON.parse(JSON.stringify(base)) as ServerGameState;
const dist = (a: any, b: any) => (Math.abs(a.q - b.q) + Math.abs(a.q + a.r - b.q - b.r) + Math.abs(a.r - b.r)) / 2;

/** 광산 8개 미만 플레이어를 봇으로, 메인 액션 전 + 삽 1개, 자원 넉넉. 소행성은 사거리 안으로(QIC 넉넉) */
function setup(g: ServerGameState) {
	const pid = (g.turnOrder ?? Object.keys(g.players)).find(id => g.map.filter(t => t.ownerId === id && t.structure === 'mine').length < 6
		&& !['ivits', 'moweyip'].includes(g.players[id].faction as string))!;
	g.currentPhase = 'main' as any;
	g.currentPlayerIndex = g.turnOrder.indexOf(pid);
	g.hasDoneMainAction = false;
	g.roundNumber = 5;
	(g as any).pendingPowerOffers = []; (g as any).pendingIncomeOrder = null; (g as any).pendingTurnEndPlayerId = undefined;
	g.pendingSpaceshipFedMine = null; g.pendingShipTechMine = null as any;
	g.botPlayerIds = [pid];
	const p: any = g.players[pid];
	p.hasPassed = false;
	p.gaiaformers = 1; p.balTakGaiaformersUsedForQic = 0; p.destroyedGaiaformers = 0;
	p.ore = 15; p.qic = 6; p.credits = 20; p.knowledge = 0; p.pendingTerraformSteps = 1;
	p.nextMineFreeFromShipTech = false; p.spaceshipFed3TfMineFree = false;
	return pid;
}
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`); ok ? pass++ : fail++; };
const tileOf = (g: ServerGameState, id: string) => g.map.find(t => t.id === id)!;
const zeroStepIds = (g: ServerGameState, pid: string, ids: string[]) => ids.filter(id => pendingStepsForbidMine(g, pid, tileOf(g, id)));

(async () => {
	// ① 신경망 봇
	{
		const g = clone(); const pid = setup(g); const p: any = g.players[pid];
		const ids = mineMoves(g, pid).map(m => (m.params as any).tileId as string);
		const bad = zeroStepIds(g, pid, ids);
		check('ai2 mineMoves: 0스텝 칸 없음', bad.length === 0, `bad=${bad.map(id => tileOf(g, id).type).join(',')}`);
		check('ai2 mineMoves: 소행성 없음', !ids.some(id => tileOf(g, id).type === 'asteroid'));
		check('ai2 mineMoves: 1스텝 이상 칸은 남음', ids.some(id => getTerraformStepsForFaction(g, p.faction, tileOf(g, id).type as any) >= 1), `n=${ids.length}`);
		const gm = generateMoves(g, pid, { freeActions: false });
		check('ai2 generateMoves: 광산만, 0스텝 없음', gm.every(m => m.type === 'build_mine') && zeroStepIds(g, pid, gm.map(m => (m.params as any).tileId)).length === 0, `types=${[...new Set(gm.map(m => m.type))].join(',')}`);
		// 비교: 삽이 없으면 소행성 후보가 원래 나오는지(맵 사정 확인)
		p.pendingTerraformSteps = 0;
		const idsNo = mineMoves(g, pid).map(m => (m.params as any).tileId as string);
		console.log(`  (참고) 삽 없을 때 소행성 후보 ${idsNo.filter(id => tileOf(g, id).type === 'asteroid').length}개 / 0스텝 후보 ${idsNo.filter(id => { const t = tileOf(g, id); return t.type === 'gaia' || t.type === 'asteroid' || getTerraformStepsForFaction(g, p.faction, t.type as any) < 1; }).length}개`);
	}
	// ② MCTS 봇
	{
		const g = clone(); const pid = setup(g);
		const a = (BotLogic as any).findBuildActionsWithPendingSteps(g, pid) as any[];
		check('mcts findBuildActionsWithPendingSteps: 0스텝 칸 없음', zeroStepIds(g, pid, a.map(x => x.params.tileId)).length === 0, `n=${a.length}`);
		const b = (BotLogic as any).findBuildActions(g, pid) as any[];
		const bIds = b.filter(x => x.type === 'build_mine').map(x => x.params.tileId);
		check('mcts findBuildActions(폴백): 0스텝 칸 없음', zeroStepIds(g, pid, bIds).length === 0, `n=${bIds.length}`);
	}
	// ③ 서버: 봇도 소행성 거부
	{
		const g = clone(); const pid = setup(g); const p: any = g.players[pid];
		const mine = g.map.filter(t => t.ownerId === pid && t.structure);
		const ast = g.map.filter(t => t.type === 'asteroid' && !t.structure).sort((x, y) => Math.min(...mine.map(m => dist(m, x))) - Math.min(...mine.map(m => dist(m, y))))[0];
		const ok = executeBuildMine(dummyIo, g, pid, ast.id, true);
		check('server: 봇 소행성(삽 보유) → 거부', !ok && ast.structure === null, `ok=${ok}`);
		check('  포머·삽 그대로', p.gaiaformers === 1 && p.pendingTerraformSteps === 1, `gf=${p.gaiaformers} steps=${p.pendingTerraformSteps}`);
		const g2 = clone(); const pid2 = setup(g2);
		const ids = mineMoves(g2, pid2).map(m => (m.params as any).tileId as string);
		const okB = ids.length > 0 && executeBuildMine(dummyIo, g2, pid2, ids[0]);
		check('server: 봇 1스텝 칸(신경망 후보 첫째) → 성공, 삽 소모', okB && (g2.players[pid2] as any).pendingTerraformSteps === 0, `ok=${okB} type=${ids[0] && tileOf(g2, ids[0]).type}`);
	}
	// ④ 2TF+무료광산이면 예외 유지
	{
		const g = clone(); const pid = setup(g); const p: any = g.players[pid];
		p.pendingTerraformSteps = 2; p.nextMineFreeFromShipTech = true;
		const home = g.map.find(t => !t.structure && !t.ownerId && t.type && !['asteroid', 'gaia', 'transdim', 'space', 'deep_space'].includes(t.type as string)
			&& !String(t.type).startsWith('ship_') && getTerraformStepsForFaction(g, p.faction, t.type as any) === 0);
		check('2TF+무료광산: 0스텝 칸 금지 아님', !!home && !pendingStepsForbidMine(g, pid, home!), `home=${home?.type}`);
	}
	// ⑤ [2026-12-31 제보] 지을 곳이 없으면 신경망 봇 후보에 삽 구매가 없어야 한다(2삽 파워 액션 뒤 광산 없이 턴이 넘어감)
	{
		const isBuy = (g: ServerGameState, pid: string, m: any) => !!stepPurchase(g, pid, m);
		const prep = () => {
			const g = clone(); const pid = setup(g); const p: any = g.players[pid];
			p.pendingTerraformSteps = 0; p.power3 = 8; p.bonusTile = 'bon-2c-terraform'; p.usedBonusAction = false;
			for (const a of g.powerActions as any[]) a.isUsed = false;
			const mars = g.map.find(t => t.type === ('ship_tf_mars' as any));
			if (mars) { p.spaceshipsEntered = [...new Set([...(p.spaceshipsEntered ?? []), mars.id])]; const sh = (g as any).spaceships?.[mars.id]; if (sh) sh.usedActionIndices = []; }
			return { g, pid, p };
		};
		const buys = (g: ServerGameState, pid: string, o = {}) => generateMoves(g, pid, { freeActions: false, ...o }).filter(m => isBuy(g, pid, m)).length;
		const a = prep();
		check('⑤ 지을 수 있으면 삽 구매 후보 있음', buys(a.g, a.pid) >= 2, `n=${buys(a.g, a.pid)}`);
		const b = prep(); b.p.ore = 0;
		check('⑤ 광석 0 → 삽 구매 후보 없음', buys(b.g, b.pid) === 0 && buys(b.g, b.pid, { allowWastedSteps: true }) >= 2, `n=${buys(b.g, b.pid)}`);
		const c = prep(); c.p.credits = 4; const before = JSON.stringify(c.p);
		const ship = generateMoves(c.g, c.pid, { freeActions: false }).filter(m => m.type === 'use_ship_action' && isBuy(c.g, c.pid, m)).length;
		check('⑤ 돈 4 → TF마스 3원 삽 없음(남는 1원으론 못 지음)', ship === 0);
		check('⑤ 후보 계산이 자원·삽을 바꾸지 않음', JSON.stringify(c.p) === before);
		const e = prep(); let k = e.g.map.filter(t => t.ownerId === e.pid && t.structure === 'mine').length;
		for (const t of e.g.map) if (k < 8 && !t.structure && !t.ownerId && t.type === ('space' as any)) { t.ownerId = e.pid; t.structure = 'mine' as any; k++; }
		check('⑤ 광산 8개 한도 → 광산·삽 구매 후보 없음', buys(e.g, e.pid) === 0 && mineMoves(e.g, e.pid).length === 0);
		// 발타크: 포머→QIC 변환이 있어야만 닿는 칸은 '지금 지을 수 있는 칸'으로 세지 않는다(변환을 먼저 한 뒤 사야 한다)
		const h = prep(); h.p.faction = 'bal_tak'; h.p.qic = 0; h.p.gaiaformers = 3; h.p.research.navigation = 0;
		const cash = mineMoves(h.g, h.pid, { cashQicOnly: true }), loose = mineMoves(h.g, h.pid);
		h.p.pendingTerraformSteps = 1;
		const okAll = mineMoves(h.g, h.pid, { cashQicOnly: true }).every(m => executeBuildMine(dummyIo, JSON.parse(JSON.stringify(h.g)), h.pid, (m.params as any).tileId));
		check('⑤ 발타크: 변환 없이 지을 수 있는 칸만 세고, 그 칸은 서버도 전부 허용', okAll && cash.length < loose.length, `now=${cash.length} loose=${loose.length}`);
		const l = prep(); l.p.faction = 'lantids'; l.p.pendingTerraformSteps = 1;
		check('⑤ 란티다: 삽을 든 채 기생 광산 후보 없음', generateMoves(l.g, l.pid).every(m => m.type !== 'build_mine' || !tileOf(l.g, (m.params as any).tileId).ownerId));
		const f = prep(); f.p.pendingTerraformSteps = 1;
		check('⑤ 삽을 든 뒤엔 광산만(자원 변환 없음)', generateMoves(f.g, f.pid).every(m => m.type === 'build_mine'));
	}
	// ⑥ [2026-12-31] 사람 란티다: 산 삽을 든 채 기생 금지, 광산이 보상인 경우(2TF+광산 타일·연방 무료 광산)와 삽이 없을 땐 허용
	{
		const tryPara = (tweak: (g: ServerGameState, p: any, pid: string) => void) => {
			const g = clone(); const pid = setup(g); const p: any = g.players[pid];
			p.faction = 'lantids'; g.botPlayerIds = []; p.pendingTerraformSteps = 0; tweak(g, p, pid);
			const mine = g.map.filter(t => t.ownerId === pid && t.structure);
			const t = g.map.filter(x => x.ownerId && x.ownerId !== pid && x.structure && !x.parasiticMine && !['gaia', 'transdim', 'asteroid'].includes(x.type as string)
				&& !String(x.type).startsWith('ship_') && getTerraformStepsForFaction(g, 'lantids', x.type as any) >= 1)
				.sort((x, y) => Math.min(...mine.map(m => dist(m, x))) - Math.min(...mine.map(m => dist(m, y))))[0];
			const ore = p.ore; let msg = '';
			const io2 = { to: () => ({ emit: (_e: string, d: any) => { if (d?.message) msg = d.message; } }), emit: () => { /* noop */ } } as any;
			const ok = executeBuildMine(io2, g, pid, t.id);
			return { ok, built: t.parasiticMine?.ownerId === pid, same: p.ore === ore, steps: p.pendingTerraformSteps, msg };
		};
		const a = tryPara((_g, p) => { p.pendingTerraformSteps = 1; });
		check('⑥ 사람 란티다 1삽 구매 → 기생 거부, 자원·삽 그대로', !a.ok && !a.built && a.same && a.steps === 1);
		const b = tryPara((g, p) => { p.pendingTerraformSteps = 2; g.hasDoneMainAction = true; });
		check('⑥ 2삽 파워 액션 뒤 → 기생 거부', !b.ok && !b.built && b.steps === 2);
		const c = tryPara(() => { /* 삽 없음 */ });
		check('⑥ 삽 없음 → 기생 허용', c.ok && c.built);
		const d = tryPara((g, p, pid) => { p.pendingTerraformSteps = 2; p.nextMineFreeFromShipTech = true; g.pendingShipTechMine = { playerId: pid } as any; g.hasDoneMainAction = true; });
		check('⑥ 2삽+광산 기술 타일 → 기생 허용(무료)', d.ok && d.built && d.same);
		const e = tryPara((_g, p) => { p.pendingTerraformSteps = 3; p.spaceshipFed3TfMineFree = true; });
		check('⑥ 3삽+무료 광산 연방 → 기생 허용(무료)', e.ok && e.built && e.same);
		const f = tryPara((g, _p, pid) => { g.pendingSpaceshipFedMine = { playerId: pid } as any; });
		check('⑥ 무한거리 무료 광산 → 기생 허용', f.ok && f.built);
	}
	console.log(`\n${pass} passed, ${fail} failed (${path.basename(file)})`);
	process.exit(fail ? 1 : 0);
})();
