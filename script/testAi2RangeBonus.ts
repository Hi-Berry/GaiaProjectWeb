/**
 * [사용자 2026-12-31] 신경망 봇 후보 생성기가 우주선 기술 '사거리 +1'(navigationBonus)을 세는가.
 *  저장된 최종 상태에서 좌석마다 사거리 보너스 0/1을 넣고, 우주선 입장·포머 배치(일반/TF마스)·잊혀진 행성·하이브 정거장 후보를 본다:
 *  ① 후보의 QIC = 서버 최소 요구량(더 내지 않음)  ② 서버가 전부 허용(우주선·포머)  ③ +1이면 후보가 줄지 않고 QIC 합은 늘지 않음
 * 실행: PORT=5181 npx tsx script/testAi2RangeBonus.ts
 */
import fs from 'fs';
import path from 'path';
import { getPlayerRangeTiles, executeEnterSpaceship, executePlaceGaiaformer, executeBuildMine, executeUpgradeStructure, executeConvertResource, ServerGameState } from '../server/gameState';
import { generateMoves, generatePendingOptions, rangePurchase } from '../server/ai2/moveGen';
import { getDistance, getRange, ALL_BONUS_TILES } from '../shared/gameConfig';

const io = { to: () => ({ emit: () => { /* noop */ } }), emit: () => { /* noop */ } } as any;
let pass = 0, fail = 0;
const check = (name: string, ok: boolean, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`); ok ? pass++ : fail++; };
const files = fs.readdirSync('logs').filter(f => /_final_state\.json$/.test(f)).sort().slice(-12);
const n: Record<string, { cand: number; over: number; rej: number; q: number[]; c: number[] }> = {};
const rec = (k: string) => (n[k] ??= { cand: 0, over: 0, rej: 0, q: [0, 0], c: [0, 0] });

for (const f of files) {
	const base: ServerGameState = JSON.parse(fs.readFileSync(path.join('logs', f), 'utf8'));
	for (const pid of base.turnOrder) for (const nav of [0, 1]) {
		const g: any = JSON.parse(JSON.stringify(base)); const p = g.players[pid];
		g.currentPhase = 'main'; g.currentPlayerIndex = g.turnOrder.indexOf(pid); g.hasDoneMainAction = false; g.roundNumber = 4; g.simulation = true;
		for (const k of Object.keys(g)) if (/^pending/.test(k)) g[k] = Array.isArray(g[k]) ? [] : null;
		g.botPlayerIds = [pid];
		Object.assign(p, { hasPassed: false, navigationBonus: nav, tempRangeBonus: false, rangeBonusActive: false, gleensNavBonusActive: false, bonusTile: null,
			qic: 3, score: 60, power1: 8, power2: 8, power3: 8, gaiaformers: 2, spaceshipsEntered: [], pendingTerraformSteps: 0 });
		p.research.navigation = 1;
		p.research.gaiaProject = Math.max(1, p.research.gaiaProject ?? 0); p.balTakGaiaformersUsedForQic = 0; p.destroyedGaiaformers = 0; // 포머를 쓸 수 있는 상태로
		// 사거리 끝을 시험하려고 건물을 2개만 남긴다
		let keep = 2; for (const t of g.map) { if (t.ownerId === pid && t.structure && keep-- <= 0) { t.ownerId = null; t.structure = null; } if (t.parasiticMine?.ownerId === pid) t.parasiticMine = undefined; if (t.spaceStation?.ownerId === pid) t.spaceStation = undefined; }
		const need = (id: string, nv = 1) => { const t = g.map.find((x: any) => x.id === id); const d = Math.min(...getPlayerRangeTiles(g, pid, true).map(a => getDistance(a, t))); return Math.max(0, Math.ceil((d - getRange(nv) - nav) / 2)); };
		const see = (k: string, id: string, q: number, ok: boolean, nv = 1) => { const r = rec(k); r.cand++; r.c[nav]++; r.q[nav] += q; if (q !== need(id, nv)) r.over++; if (!ok) r.rej++; };
		const copy = () => JSON.parse(JSON.stringify(g));
		for (const m of generateMoves(g, pid, { freeActions: false }) as any[]) {
			if (m.type === 'enter_spaceship') see('우주선 입장', m.params.tileId, m.params.qicToUse, executeEnterSpaceship(io, copy(), pid, m.params.tileId, m.params.useRangeBonus, m.params.qicToUse) === null);
			// 발타크는 포머→QIC 변환을 전제로 가진 QIC보다 먼 칸도 후보에 남긴다(탐색이 두기 전에 서버 규칙으로 거른다) → 허용 검사에선 제외
			if (m.type === 'place_gaiaformer' && p.faction === 'bal_tak' && m.params.qicUsed > p.qic) continue;
			if (m.type === 'place_gaiaformer') see('포머 배치', m.params.tileId, m.params.qicUsed, executePlaceGaiaformer(io, copy(), pid, m.params.tileId, m.params.qicUsed));
		}
		g.pendingTFMarsGaiaProject = { playerId: pid, shipTileId: 'x' };
		for (const m of (generatePendingOptions(g, pid)?.options ?? []) as any[]) if (m.type === 'place_gaiaformer') see('포머 배치(TF마스·보너스)', m.params.tileId, m.params.qicUsed, true);
		g.pendingTFMarsGaiaProject = null; g.pendingLostPlanet = { playerId: pid }; p.research.navigation = 5;
		for (const m of (generatePendingOptions(g, pid)?.options ?? []) as any[]) see('잊혀진 행성', m.params.tileId, m.params.qicToSpend, true, 5);
		g.pendingLostPlanet = null; p.research.navigation = 1; p.faction = 'ivits'; p.qic = 0;
		for (const m of generateMoves(g, pid, { freeActions: false }) as any[]) if (m.type === 'place_ivits_space_station') see('하이브 정거장', m.params.tileId, 0, need(m.params.tileId) === 0);
	}
}
// ④ 사거리 보너스(트왈라잇 1K +3·보너스 타일 +3·글린 +2): 쓸 곳이 있을 때만 켜고, 켠 뒤엔 보너스 덕을 보는 수만 — 전부 서버 허용
// ⑤ 매드안드로이드는 교역소→아카데미(연구소에선 불가)  ⑥ 네블라스만 1파워→포머+1지식
{
	let bought = 0, useful = 0, held = 0, rejected = 0, wasteful = 0, shipFlag = 0, mutated = 0, bes = 0, besBad = 0, nev = 0, nevBad = 0;
	const drained: number[] = [];
	const setup = (base: ServerGameState, pid: string) => {
		const g: any = JSON.parse(JSON.stringify(base)); const p = g.players[pid];
		g.currentPhase = 'main'; g.currentPlayerIndex = g.turnOrder.indexOf(pid); g.hasDoneMainAction = false; g.roundNumber = 4; g.simulation = true; g.botPlayerIds = [pid];
		for (const k of Object.keys(g)) if (/^pending/.test(k)) g[k] = Array.isArray(g[k]) ? [] : null;
		Object.assign(p, { hasPassed: false, tempRangeBonus: false, rangeBonusActive: false, gleensNavBonusActive: false, qic: 0, ore: 6, credits: 12, knowledge: 4, score: 60, power1: 2, power2: 2, power3: 4,
			spaceshipsEntered: [], pendingTerraformSteps: 0, usedBonusAction: false, usedSpecialActions: [], nextMineFreeFromShipTech: false, spaceshipFed3TfMineFree: false });
		p.research.navigation = 1;
		let keep = 3; for (const t of g.map) if (t.ownerId === pid && t.structure && keep-- <= 0) { t.ownerId = null; t.structure = null; }
		return { g, p };
	};
	for (const f of files) {
		const base: ServerGameState = JSON.parse(fs.readFileSync(path.join('logs', f), 'utf8'));
		for (const pid of base.turnOrder) for (const kind of ['twilight', 'range_3', 'gleens']) {
			const { g, p } = setup(base, pid);
			const tw = g.map.find((t: any) => t.type === 'ship_twilight');
			if (kind === 'twilight') { if (!tw) continue; p.spaceshipsEntered = [tw.id]; g.spaceships = { ...(g.spaceships ?? {}), [tw.id]: { unlocked: true, occupants: [pid], usedActionIndices: [] } }; }
			p.bonusTile = kind === 'range_3' ? ALL_BONUS_TILES.find(b => b.specialAction === 'range_3')!.id : null;
			if (kind === 'gleens') p.faction = 'gleens';
			const before = JSON.stringify(p);
			const buys = () => (generateMoves(g, pid) as any[]).filter(m => { const r = rangePurchase(g, m); return r && (kind === 'twilight' ? r.knowledge === 1 : r.knowledge === 0); });
			const b = buys(); if (JSON.stringify(p) !== before) mutated++;
			const poor = JSON.parse(JSON.stringify(p));
			if (b.length) {
				bought++;
				const flag = rangePurchase(g, b[0])!.flag; p[flag] = true;
				const ms = generateMoves(g, pid) as any[]; if (ms.length) useful++;
				for (const m of ms) {
					held++;
					if (!['build_mine', 'place_gaiaformer', 'enter_spaceship'].includes(m.type)) { wasteful++; continue; }
					if (m.type === 'enter_spaceship' && flag === 'rangeBonusActive') { shipFlag++; }
					const run = (on: boolean) => { const c = JSON.parse(JSON.stringify(g)); c.players[pid][flag] = on; const q = m.params;
						return m.type === 'build_mine' ? executeBuildMine(io, c, pid, q.tileId) : m.type === 'place_gaiaformer' ? executePlaceGaiaformer(io, c, pid, q.tileId, q.qicUsed) : executeEnterSpaceship(io, c, pid, q.tileId, q.useRangeBonus, q.qicToUse) === null; };
					if (!run(true)) rejected++;
					if (run(false)) wasteful++; // 정큐 0이라 보너스 없이도 되면 낭비
				}
				g.players[pid] = poor;
			}
			// 자원을 비우고 배 입장도 막으면 살 이유가 없다
			Object.assign(g.players[pid], { ore: 0, credits: 0, gaiaformers: 0, score: 0, tempRangeBonus: false, rangeBonusActive: false, gleensNavBonusActive: false });
			drained.push(buys().length);
		}
		// 매안·네블라스
		for (const pid of base.turnOrder) for (const fac of ['bescods', 'nevlas', 'itars', 'terran']) {
			const { g, p } = setup(base, pid); p.faction = fac;
			const mine = g.map.filter((t: any) => t.ownerId === pid && t.structure && t.structure !== 'lost_planet_mine'); if (mine.length < 2) continue;
			for (const t of g.map) if (t.ownerId === pid && t.structure === 'academy') t.structure = 'mine';
			mine[0].structure = 'trading_station'; mine[1].structure = 'research_lab';
			const ms = generateMoves(g, pid) as any[];
			const ac = ms.filter(m => m.type === 'upgrade_structure' && /^academy/.test(m.params.target));
			const okAc = ac.every(m => executeUpgradeStructure(io, JSON.parse(JSON.stringify(g)), pid, m.params.tileId, m.params.target));
			bes++; if (!okAc || ac.length < 2 || !ac.every(m => g.map.find((t: any) => t.id === m.params.tileId).structure === (fac === 'bescods' ? 'trading_station' : 'research_lab'))) besBad++;
			nev++; const cv = ms.some(m => m.type === 'convert_resource' && m.params.type === '1power-to-1k-gaiaformer');
			if (cv !== (fac === 'nevlas') || (cv && !executeConvertResource(io, JSON.parse(JSON.stringify(g)), pid, '1power-to-1k-gaiaformer'))) nevBad++;
		}
	}
	check('④ 쓸 곳이 있으면 사거리 보너스 구매 후보 있음, 켠 뒤 둘 수가 있음', bought > 0 && useful === bought, `${bought}회`);
	check('④ 켠 뒤 후보는 전부 사거리를 쓰는 수이고 보너스가 있어야만 됨', held > 0 && wasteful === 0, `후보 ${held} · 낭비 ${wasteful}`);
	check('④ 켠 뒤 후보를 서버가 전부 허용(보너스 타일 +3으로 우주선 입장 포함)', rejected === 0 && shipFlag > 0, `거부 ${rejected} · 우주선 ${shipFlag}`);
	check('④ 자원이 없으면 구매 후보 없음', drained.length > 0 && drained.every(x => x === 0), `${drained.filter(x => x).length}/${drained.length}`);
	check('④ 후보 계산이 플레이어 상태를 바꾸지 않음', mutated === 0);
	check('⑤ 매안은 교역소→아카데미, 나머지는 연구소→아카데미만(서버 허용)', bes > 0 && besBad === 0, `${bes}좌석 · 어긋남 ${besBad}`);
	check('⑥ 1파워→포머+1지식은 네블라스만(서버 허용)', nev > 0 && nevBad === 0, `${nev}좌석 · 어긋남 ${nevBad}`);
}
for (const [k, r] of Object.entries(n)) {
	check(`${k}: QIC가 서버 최소 요구량과 같음`, r.cand > 0 && r.over === 0, `후보 ${r.cand} · 어긋남 ${r.over}`);
	check(`${k}: 서버 허용`, r.rej === 0, `거부 ${r.rej}`);
	check(`${k}: 사거리 +1이면 갈 수 있는 칸이 늘어남(같거나 많음)`, r.c[1] >= r.c[0], `${r.c[0]} → ${r.c[1]}칸 · 칸당 QIC ${(r.q[0] / r.c[0]).toFixed(2)} → ${(r.q[1] / r.c[1]).toFixed(2)}`);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
