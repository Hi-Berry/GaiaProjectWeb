/**
 * [사용자 제보 2026-12-04] 봇이 TF마스 3C로 삽을 산 뒤 소행성에 지어 삽·3C를 버리고 포머를 부쉈다.
 *  서버 가드가 봇을 예외로 둬서 통과 → 예외 제거 + 두 봇 후보 생성기에서 0스텝 칸 제외.
 *  ① 신경망 봇 mineMoves / generateMoves: 삽 1개 들고 있으면 소행성·0스텝 칸 없음, 1스텝 이상 칸은 있음
 *  ② MCTS 봇 findBuildActionsWithPendingSteps·findBuildActions: 0스텝 칸 없음
 *  ③ 서버 executeBuildMine: 봇이어도 소행성 거부(포머·삽 그대로), 1스텝 칸은 성공
 *  ④ 2TF+무료광산(nextMineFreeFromShipTech) 보유 시엔 가드 예외 그대로
 * 실행: npx tsx script/testPendingStepsZeroStepBot.ts [final_state.json]
 */
import fs from 'fs';
import path from 'path';
import { executeBuildMine, pendingStepsForbidMine, ServerGameState } from '../server/gameState';
import { mineMoves, generateMoves } from '../server/ai2/moveGen';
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
	console.log(`\n${pass} passed, ${fail} failed (${path.basename(file)})`);
	process.exit(fail ? 1 : 0);
})();
