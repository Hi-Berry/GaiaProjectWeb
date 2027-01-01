/**
 * [사용자 2026-12-31] ① 기존 봇이 무한거리 무료 광산(연방 보상)을 지을 때 서버가 거부하는 칸(남의 포머·안 익은 내 포머·포머 없는 소행성)을 안 고르는가
 *  ② 네블라스: 지식 2~3에서 모자란 1~2를 3그릇 토큰으로 채워 바로 연구하는 묶음 수가 정확한 조건에서만 나오고 서버가 전부 허용하는가
 * 실행: PORT=5182 npx tsx script/testBotFreeMineNevlasResearch.ts
 */
import fs from 'fs';
import path from 'path';
import { BotLogic } from '../server/ai/bot';
import { generateMoves, tryApply } from '../server/ai2/moveGen';
import { prepareHeadless } from '../server/ai2/headlessDriver';

const io = { to: () => ({ emit: () => { /* noop */ } }), emit: () => { /* noop */ } } as any;
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`); ok ? pass++ : fail++; };
const files = fs.readdirSync('logs').filter(f => /_final_state\.json$/.test(f)).sort().slice(-20);
const load = (f: string, i: number) => {
	const g: any = prepareHeadless(JSON.parse(fs.readFileSync(path.join('logs', f), 'utf8')));
	const pid = g.turnOrder[i % g.turnOrder.length], p = g.players[pid];
	g.currentPhase = 'main'; g.currentPlayerIndex = g.turnOrder.indexOf(pid); g.hasDoneMainAction = false; g.roundNumber = 4; g.botPlayerIds = [...g.turnOrder];
	for (const k of Object.keys(g)) if (/^pending/.test(k)) g[k] = Array.isArray(g[k]) ? [] : null;
	Object.assign(p, { hasPassed: false, pendingTerraformSteps: 0, tempRangeBonus: false, rangeBonusActive: false, gleensNavBonusActive: false, pendingGaiaformerTiles: [], ore: 8, credits: 12, qic: 3 });
	return { g, pid, p, other: g.turnOrder.find((x: string) => x !== pid) };
};

(async () => {
	// ① 봇이 고른 칸을 거부 칸으로 바꿔 가며 다시 고르게 한다
	for (const mode of ['남의 포머', '안 익은 내 포머', '포머 없는 소행성']) {
		let n = 0, same = 0, rejected = 0;
		for (let i = 0; i < files.length; i++) {
			const { g, pid, p, other } = load(files[i], i);
			let kept = 0; for (const t of g.map) { if (t.parasiticMine?.ownerId === pid) t.parasiticMine = undefined; if (t.ownerId === pid && t.structure === 'mine' && ++kept > 3) { t.ownerId = null; t.structure = null; } } // 8개 한도(기생 광산 포함) 밑으로
			g.pendingSpaceshipFedMine = { playerId: pid }; g.hasDoneMainAction = true; p.faction = 'terran';
			if (mode === '포머 없는 소행성') { p.gaiaformers = 0; for (const t of g.map) if (!t.ownerId && t.structure === null && t.type === 'asteroid') t.type = 'terra'; }
			const a: any = await BotLogic.getNextMove(g, pid, true); if (a?.type !== 'build_mine') continue;
			const t = g.map.find((x: any) => x.id === a.params.tileId);
			if (mode === '포머 없는 소행성') t.type = 'asteroid'; else { t.type = 'gaia'; t.hasGaiaformer = true; t.gaiaformerOwnerId = mode === '남의 포머' ? other : pid; }
			const b: any = await BotLogic.getNextMove(g, pid, true); if (b?.type !== 'build_mine') continue;
			n++; if (b.params.tileId === t.id) same++;
			if (!await BotLogic.performAction(io, g, b, pid) || g.pendingSpaceshipFedMine) rejected++;
		}
		check(`① 무료 광산 — ${mode} 칸을 피하고 서버가 허용`, n >= 10 && same === 0 && rejected === 0, `${n}번 · 그 칸 선택 ${same} · 거부 ${rejected}`);
	}
	// ② 지식 0~5 × 3그릇 0~3 × 종족
	let made = 0, bad = 0, rejected = 0, wrongAfter = 0, mutated = 0;
	for (let i = 0; i < files.length; i++) for (const fac of ['nevlas', 'itars']) for (let k = 0; k <= 5; k++) for (let p3 = 0; p3 <= 3; p3++) {
		const { g, pid, p } = load(files[i], i); p.faction = fac;
		Object.assign(p, { knowledge: k, power1: 2, power2: 2, power3: p3, gaiaformerPower: 0 }); p.research.science = 1; p.research.economy = 2;
		const before = JSON.stringify(p);
		const ms = (generateMoves(g, pid) as any[]).filter(m => m.type === 'advance_research');
		if (JSON.stringify(p) !== before) mutated++;
		const packed = ms.filter(m => m.preActions?.length), gap = 4 - k;
		const want = fac === 'nevlas' && (k === 2 || k === 3) && p3 >= gap;
		if (want !== packed.length > 0 || packed.some(m => m.preActions.length !== gap) || (k >= 4) !== (ms.length > packed.length)) bad++;
		for (const m of packed) {
			made++; const s: any = await tryApply(g, pid, m); if (!s) { rejected++; continue; }
			const q = s.players[pid]; // 토큰은 포머 칸으로 gap개
			if (q.gaiaformerPower !== gap || q.research[m.params.trackId] !== p.research[m.params.trackId] + 1) wrongAfter++;
		}
	}
	check('② 네블라스 + 지식 2~3 + 토큰이 모자란 만큼 있을 때만 묶음 연구', bad === 0, `어긋남 ${bad}`);
	check('② 묶음 연구를 서버가 전부 허용', made > 0 && rejected === 0, `${made}개 · 거부 ${rejected}`);
	check('② 토큰은 모자란 만큼만 포머 칸으로, 트랙은 한 칸', wrongAfter === 0, `어긋남 ${wrongAfter}`);
	check('② 후보 계산이 플레이어 상태를 바꾸지 않음', mutated === 0);
	console.log(`\n${pass} passed, ${fail} failed`);
	process.exit(fail ? 1 : 0);
})();
