/** [2027-01-01] 실전 '굴려서 고르기'(AI2_ROLLOUT) 점검: 꺼짐=굴림 없음 · 시간 상한 준수 · 원본 상태 불변 · 고른 수 합법 · 사람 좌석이 있어도 굴림이 끝남 · 시간이 모자라면 탐색 선택.
 *  PORT=5171 AI2_ROLL_MODELS=a.onnx,b.onnx npx tsx script/testAi2Rollout.ts */
import * as fs from 'fs';
import { StateCloner } from '../server/ai/stateCloner';
import { prepareHeadless, runToEnd, botFastPolicy } from '../server/ai2/headlessDriver';
import { ai2LiveDecide } from '../server/ai2/live';
import { tryApply } from '../server/ai2/moveGen';
import { ServerGameState } from '../server/gameState';
let bad = 0; const ok = (c: boolean, m: string) => { if (!c) { bad++; console.log('✗', m); } };
(async () => {
	const starts: string[] = JSON.parse(fs.readFileSync('data/ai2/model_v1.val_starts.json', 'utf8')).slice(0, 2);
	const picks: { g: ServerGameState; pid: string }[] = [];
	for (const s of starts) {
		const g = prepareHeadless(JSON.parse(fs.readFileSync(`logs/round-start/${s}_r1.json`, 'utf8'))); const seen = new Set<number>();
		await runToEnd(g, async (gm, d) => { const r = gm.roundNumber ?? 0; if (d.kind === 'main' && gm.currentPhase === 'main' && !gm.hasDoneMainAction && r >= 1 && !seen.has(r) && Math.random() < 0.3) { seen.add(r); picks.push({ g: StateCloner.cloneGameStateForSimulation(gm), pid: d.playerId }); } return botFastPolicy(gm, d); }, { botParity: true, ai2Seats: new Set(g.turnOrder) });
	}
	const sum: Record<string, number[]> = {};
	for (const { g, pid } of picks) {
		g.botPlayerIds = [pid]; // 나머지 셋은 사람
		const before = JSON.stringify(g);
		for (const [name, on, cap] of [['끔', '0', 30000], ['30초', '1', 30000], ['3.75초(운영 30초 상당)', '1', 3750], ['0.3초', '1', 300]] as const) {
			if (on === '0') process.env.AI2_ROLLOUT = '0'; else delete process.env.AI2_ROLLOUT; /* 기본값 = 켬 */ const r = await ai2LiveDecide(g, pid, [], cap);
			if (r.reason === 'not-decidable') continue;
			ok(!!r.action, `${name}: 수 없음 ${r.reason}`); ok(JSON.stringify(g) === before, `${name}: 원본 상태 변경`);
			ok(r.ms <= cap * 1.1 + 150, `${name}: 시간 초과 ${r.ms}ms R${g.roundNumber}`); ok(on === '1' || r.rolls === undefined, '끔인데 굴림');
			if (r.action) ok(!!(await tryApply(prepareHeadless(g), pid, r.action)), `${name}: 불법 수 ${JSON.stringify(r.action)}`);
			const a = (sum[name] ??= [0, 0, 0, 0, 0, 0]); a[0]++; a[1] += r.ms; a[2] = Math.max(a[2], r.ms); a[3] += r.rolls ?? 0; a[4] += +!!r.rollChanged; a[5] += +(r.rolls === 0);
		}
	}
	for (const [k, a] of Object.entries(sum)) console.log(`${k}: ${a[0]}국면 · 평균 ${(a[1] / a[0]).toFixed(0)}ms 최대 ${a[2]}ms · 굴림 ${(a[3] / a[0]).toFixed(1)}회 · 바꿈 ${a[4]} · 굴림 못 함 ${a[5]}`);
	console.log(bad ? `실패 ${bad}` : '통과'); process.exit(bad ? 1 : 0);
})();
