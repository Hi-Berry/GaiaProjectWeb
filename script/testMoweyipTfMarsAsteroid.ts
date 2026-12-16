/**
 * [사용자 제보 2026-12-04] "모웨이드로 TF마스 3C(돈 삽) 누른 뒤 소행성 누르면 포머 부수고 건설된다" (봇전, 사람 플레이)
 *   로그: 'TF Mars: 3C → 1 Terraform' 다음 줄에 'Used 1 Gaiaformer'.
 * 실서버 재현: 사람 모웨이드(시작부터 TF마스 탑승, 포머 1) + 봇 3 → 첫 메인 차례에 TF마스 3C → 소행성 build_mine.
 *   기대: 서버가 거부("테라포밍 스텝을 구매한 상태에서는…"), 포머·광산 그대로, 삽 1 유지.
 * 사용: 서버(5297) 띄운 뒤 URL=http://localhost:5297 npx tsx script/testMoweyipTfMarsAsteroid.ts
 */
import { io, type Socket } from 'socket.io-client';
import { FACTIONS } from '@shared/gameConfig';

const URL = process.env.URL ?? 'http://localhost:5297';
const A = io(URL, { transports: ['websocket'] });
let gameId = '', me = '', last: any = null, driving = true;
const placed = new Set<string>(); let picked = false; let incomeKey = '';
let bad = 0;
const check = (ok: boolean, msg: string) => { if (!ok) bad++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const emit = <T = any>(s: Socket, ev: string, p: any) => new Promise<T>((res) => { s.emit(ev, p, (r: T) => res(r)); setTimeout(() => res(undefined as any), 5000); });
const errors: string[] = [];
A.on('game_error', (e: any) => errors.push(e?.message ?? String(e)));
setTimeout(() => { console.log('RETRY 시간 초과'); process.exit(2); }, 180_000);

function drive(g: any) {
	if (!driving || !g?.players) return;
	if (g.pendingIncomeOrder?.playerId === me) {
		const k = JSON.stringify(g.pendingIncomeOrder.incomeItems ?? []);
		if (incomeKey !== k) { incomeKey = k; A.emit('select_all_income_items', { gameId }); setTimeout(() => A.emit('finish_income_selection', { gameId }), 120); }
		return;
	}
	if (g.turnOrder?.[g.currentPlayerIndex] !== me) return;
	if (g.currentPhase === 'startingMines') {
		const home = FACTIONS.find((f: any) => f.id === g.players[me]?.faction)?.homePlanet;
		const t = (g.map || []).find((x: any) => !x.ownerId && x.type === home && !placed.has(x.id));
		if (t) { placed.add(t.id); A.emit('place_starting_mine', { gameId, tileId: t.id, factionId: g.players[me]?.faction }); }
	} else if (g.currentPhase === 'bonusSelection' && !picked) {
		const t = (g.availableBonusTiles || [])[0];
		if (t) { picked = true; A.emit('select_bonus_tile', { gameId, bonusTileId: t.id ?? t }); }
	}
}
A.on('game_updated', (g: any) => { last = g; drive(g); });
setInterval(() => { if (last) drive(last); }, 600);

A.on('connect', async () => {
	await emit(A, 'admin_set_mcts_time_ms', { timeMs: 50 });
	await emit(A, 'admin_set_bot_delay_ms', { delayMs: 300 });
	const r = await emit<any>(A, 'create_game', { playerName: '모웨사람' }); gameId = r.gameId; me = r.playerId;
	A.emit('auto_setup_test', { gameId, fixedSetup: { seatFactions: ['moweyip', 'terran', 'xenos', 'ambas'] } });

	const myMain = () => last?.currentPhase === 'main' && last.turnOrder?.[last.currentPlayerIndex] === me && !last.pendingIncomeOrder && !last.pendingTurnEndPlayerId && !last.hasDoneMainAction;
	const t0 = Date.now(); while (!myMain() && Date.now() - t0 < 150_000) await sleep(200);
	if (!myMain()) { console.log('RETRY 내 메인 차례가 오지 않았다'); process.exit(2); }
	driving = false;
	const p0 = last.players[me];
	console.log(`종족 ${p0.faction}, 포머 ${p0.gaiaformers}, 라운드 ${last.roundNumber}`);
	await emit(A, 'admin_set_player_state', { gameId, targetPlayerId: me, adminCode: '381412', resources: { credits: 20, qic: 10, ore: 10, knowledge: 10 } });
	await sleep(400);

	const tfMars = (last.map || []).find((t: any) => t.type === 'ship_tf_mars');
	errors.length = 0;
	A.emit('use_ship_action', { gameId, shipTileId: tfMars.id, actionIndex: 3 });
	await sleep(700);
	const p1 = last.players[me];
	check((p1.pendingTerraformSteps ?? 0) === 1 && p1.credits === 17, `TF마스 3C → 삽 1개, 돈 20→${p1.credits} (오류: ${errors.join(' / ') || '없음'})`);

	const ast = (last.map || []).find((t: any) => t.type === 'asteroid' && !t.structure);
	const gfBefore = p1.gaiaformers;
	errors.length = 0;
	A.emit('build_mine', { gameId, tileId: ast.id, useGaiaformer: true });
	await sleep(900);
	const p2 = last.players[me];
	const tile = last.map.find((t: any) => t.id === ast.id);
	console.log(`소행성 클릭 뒤: 광산=${tile.structure ?? '없음'} 소유=${tile.ownerId === me ? '나' : tile.ownerId ?? '-'} 포머 ${gfBefore}→${p2.gaiaformers} 삽 ${p2.pendingTerraformSteps} 돈 ${p2.credits} 광석 ${p2.ore} | 오류: ${errors.join(' / ') || '없음'}`);
	console.log('로그 꼬리:', (last.gameLog || []).slice(-4).map((e: any) => `${last.players[e.playerId]?.name ?? ''}:${e.action}(${e.details ?? ''})`).join(' → '));
	check(tile.structure == null, '삽을 산 상태로 소행성 광산이 지어지지 않음');
	check(p2.gaiaformers === gfBefore, '포머가 그대로');
	check((p2.pendingTerraformSteps ?? 0) === 1, '삽 1개 유지');
	console.log(bad === 0 ? '\n전부 통과' : `\n${bad}건 실패`);
	A.close(); process.exit(bad === 0 ? 0 : 1);
});
