/**
 * [ai2 0단계 2026-10-05] 합법 수 생성기 — 기존 봇 후보 생성(getCandidateMoves: 휴리스틱 게이트·점수, 수당 ~6.5ms)을
 * 대체하는 '규칙상 둘 수 있는 수'의 넓은 열거.
 *
 * 설계:
 *   - 의사-합법(pseudo-legal): 싼 필터(소유·자원 하한·거리 상한·사용 여부)만 걸고 넓게 뽑는다. 진짜 합법 여부는
 *     탐색이 그 수를 펼칠 때 서버 performAction 결과로 판정한다(isLegal). 규칙을 여기서 다시 구현하지 않는다.
 *   - 프리액션(변환·번)은 preActions로 묶지 않고 '턴 안의 개별 수'로 낸다 — 변환 조합 폭발 없이 완전성 확보.
 *     턴은 메인 액션 후 end_turn으로 끝난다(패스도 메인 액션).
 *   - 휴리스틱 게이트 없음: 전략 판단(QIC 예약·연방 미루기 등)은 정책/가치망 몫.
 *   - 턴 중 보류 선택(기술 타일·이클립스 연구 등)은 지금은 구동기가 기존 봇으로 자동 해소 — 여기선 메인 결정만 다룬다.
 *
 * 예외(아직 기존 코드 재사용): 연방은 FederationPlanner(기하 탐색)를 쓴다 — 위성 조합 열거는 별도 과제.
 */
import { BotAction } from '../ai/bot';
import { BotLogic } from '../ai/bot';
import { FederationPlanner } from '../ai/federationPlanner';
import { StateCloner } from '../ai/stateCloner';
import { stripHeavy } from './headlessDriver';
import { ServerGameState, getStructureCount, hasActiveRangeBonus, getEffectiveGaiaformers, pendingStepsForbidMine, upgradeRejectReason, researchRejectReason, techActionRejectReason, getLegalEclipseAsteroidMineTileIds } from '../gameState';
import { getRange, getEffectiveBaseRange, getDistance, ALL_BONUS_TILES, getTerraformCost, getTerraformStepsForFaction, getGaiaBaseQic, getFederationEntries, SHIP_TECH_TILES, BUILDING_LIMITS } from '@shared/gameConfig';
import type { ResearchTrack, HexTile } from '@shared/gameConfig';

const TRACKS: ResearchTrack[] = ['terraforming', 'navigation', 'artificialIntelligence', 'gaiaProject', 'economy', 'science'];
const SHIP_TYPES = new Set(['ship_twilight', 'ship_rebellion', 'ship_tf_mars', 'ship_eclipse']);
const NON_PLANET = new Set(['space', 'deep_space', 'transdim', 'lost_fleet_ship']);
const CONVERT_TYPES = ['1qic-to-1ore', '1ore-to-1credit', '1knowledge-to-1credit', '1power-to-1credit', '3power-to-1ore',
	'4power-to-1qic', '4power-to-1knowledge', '1ore-to-1token', '2power-to-1ore-1credit', '3power-to-2ore', '1brain-to-3credit', '1power-to-1k-gaiaformer'];
const io = { to: () => ({ emit: () => { /* noop */ } }), emit: () => { /* noop */ } } as any;

/** 수의 동일성 키(중복 제거·커버리지 비교용) — preActions는 무시 */
export function moveKey(a: BotAction): string {
	const p: any = a.params ?? {};
	return [a.type, p.tileId, p.target, p.trackId, p.actionId, p.shipTileId, p.actionIndex, p.targetTileId, p.bonusTileId,
		p.rewardId, p.artifactId, p.mineTileId, p.type, p.useBrain ? 'B' : '', p.techTileId, p.advancedTileId, p.coverTileId, p.advanceToLevel5 ? 'L5' : ''].filter(x => x != null && x !== '').join('|');
}

function myAnchors(game: ServerGameState, pid: string): HexTile[] {
	return game.map.filter(t => (t.ownerId === pid && t.structure && t.structure !== 'ship')
		|| ((t as any).spaceStation?.ownerId === pid) || ((t as any).parasiticMine?.ownerId === pid));
}

/** 내 건물에서 최소 거리 → 필요한 QIC(사거리 r, 2칸당 1Q). 상한 필터용 근사 — 정확한 비용은 서버가 판정. */
function minDist(anchors: HexTile[], t: HexTile): number {
	let m = Infinity; for (const a of anchors) { const d = getDistance(a, t); if (d < m) m = d; } return m;
}

const fedCache = new Map<string, any[]>();
const FED_CACHE_MAX = 20000;
export const fedCacheStats = { hit: 0, miss: 0 };
/** 연방 탐색 결과가 의존하는 것: 보드 점유(건물·기생·정거장·포머)·연방 헥스·위성·토큰/QIC·보상 풀·라운드·내 타일/연방 수 */
function fedKey(game: ServerGameState, pid: string): string {
	const p: any = game.players[pid];
	let occ = '';
	for (const t of game.map as any[]) if (t.structure || t.parasiticMine || t.spaceStation) occ += `${t.id}:${t.ownerId ?? ''}${t.structure ?? ''}${t.parasiticMine?.ownerId ?? ''}${t.spaceStation?.ownerId ?? ''};`;
	return [pid, game.roundNumber, p.power1, p.power2, p.power3, p.qic, p.brainStoneBowl ?? '', p.brainStoneInGaia ? 1 : 0,
		(p.techTiles ?? []).join(','), (p.federations ?? []).length, JSON.stringify((game as any).playerFederationHexes ?? {}),
		JSON.stringify((game as any).satellites ?? {}), JSON.stringify((game as any).federationPool ?? {}), occ].join('|');
}
function federationMoves(game: ServerGameState, pid: string): any[] {
	const key = fedKey(game, pid);
	const hit = fedCache.get(key);
	if (hit) { fedCacheStats.hit++; return hit; }
	fedCacheStats.miss++;
	let res: any[] = [];
	try { res = FederationPlanner.getFederationActions(game, pid, 0, 8); } catch { /* 플래너 실패는 연방 수 없음으로 */ }
	if (fedCache.size >= FED_CACHE_MAX) fedCache.clear();
	fedCache.set(key, res);
	return res;
}

/** 일반 광산 수(메인 액션 또는 메인 뒤 보류된 테라포밍 스텝·무료 광산 해소에 공용)
 *  cashQicOnly: 변환으로 만들 QIC(발타크 포머·하드시 할라 4C)를 세지 않는다 = 변환 없이 지금 바로 지을 수 있는 칸만. */
export function mineMoves(game: ServerGameState, pid: string, opts: { cashQicOnly?: boolean } = {}): BotAction[] {
	const p: any = game.players[pid];
	const out: BotAction[] = [];
	// [2026-12-31] 광산 8개 한도 — 전엔 안 봐서, 한도가 찬 봇이 지을 수 있다고 보고 삽을 사고 버렸다
	if (getStructureCount(game, pid, 'mine') >= BUILDING_LIMITS.mine) return out;
	const ore = p.ore ?? 0, cr = p.credits ?? 0, qic = p.qic ?? 0;
	const anchors = myAnchors(game, pid);
	const range = getEffectiveBaseRange(p); // 우주선 기술 'Nav+1' 포함(서버와 같은 식)
	// 광산(일반·가이아·소행성): 빈 행성. 지금 자원으로 낼 수 있는 비용만(광석=1+테라포밍, QIC=사거리+가이아 기본) — 변환이 필요하면
	//   변환(프리액션 수) 뒤 상태에서 합법이 된다. 비용 공식은 상한 근사, 최종 판정은 서버.
	const tfCost = getTerraformCost(p.research?.terraforming ?? 0);
	const freeSteps = p.pendingTerraformSteps ?? 0;
	const qicAvail = opts.cashQicOnly ? qic : qic + (p.faction === 'bal_tak' ? (p.gaiaformers ?? 0) : 0) + (p.faction === 'hadsch_hallas' ? Math.floor(cr / 4) : 0);
	const baseRange = range;
	for (const t of game.map) {
		if (t.ownerId || t.structure || !t.type || SHIP_TYPES.has(t.type)) continue;
		const formedMine = t.hasGaiaformer && (t as any).gaiaformerOwnerId === pid && (p.pendingGaiaformerTiles ?? []).includes(t.id);
		if (t.hasGaiaformer && !formedMine) continue;
		if (NON_PLANET.has(t.type) && !formedMine) continue;
		// [2026-12-04 사용자 제보] 삽(TF마스 3C·3PW·보너스)을 들고 0스텝 칸(소행성·가이아·모행성·내 포머 칸)에 지으면
		//   삽이 버려진다 — 서버 가드와 같은 판정으로 제외(이 봇이 TF마스 3C 뒤 소행성에 지어 3C·포머를 날렸다).
		if (pendingStepsForbidMine(game, pid, t as any)) continue;
		const d = minDist(anchors, t);
		const rangeQ = Math.max(0, Math.ceil((d - baseRange) / 2));
		if (rangeQ > qicAvail) continue;
		const freeMine = !!(p.nextMineFreeFromShipTech || p.spaceshipFed3TfMineFree); // 우주선 기술·연방 무료 광산(비용은 서버 판정)
		if (t.type === 'asteroid') { if (getEffectiveGaiaformers(p) < 1) continue; } // 무료 광산이어도 포머 필요, 발타크가 QIC로 바꿔 잠근 포머는 못 씀(서버 동일)
		else if (freeMine) { /* 비용 필터 생략 */ }
		else if (formedMine) { if (ore < 1 || cr < 2) continue; }
		else if (t.type === 'gaia') {
			const gq = p.faction === 'gleens' ? 0 : getGaiaBaseQic(p.faction);
			if (ore < 1 + (p.faction === 'gleens' ? 1 : 0) || cr < 2 || rangeQ + gq > qicAvail) continue;
		} else {
			const steps = Math.max(0, getTerraformStepsForFaction(game as any, p.faction, t.type as any) - freeSteps);
			if (ore < 1 + steps * tfCost || cr < 2) continue;
		}
		out.push({ type: 'build_mine', params: { tileId: t.id } });
	}
	return out;
}

/** 사거리를 쓰는 수(사거리 보너스가 듣는 수): 광산·란티다 기생 광산·가이아포머 배치·우주선 입장 */
function rangeActionMoves(game: ServerGameState, pid: string): BotAction[] {
	const p: any = game.players[pid];
	const out: BotAction[] = [];
	const ore = p.ore ?? 0, cr = p.credits ?? 0, qic = p.qic ?? 0;
	const anchors = myAnchors(game, pid);
	// [사용자 2026-12-31] 우주선 기술 'Nav+1'(navigationBonus)이 빠져 우주선 입장·포머 배치에 QIC를 더 내거나 갈 수 있는 칸을 놓쳤다 → 서버와 같은 공용 식
	const range = getEffectiveBaseRange(p);
	const reach = range + 2 * (qic + (p.faction === 'bal_tak' ? (p.gaiaformers ?? 0) : 0));

	out.push(...mineMoves(game, pid));
	// 란티다 기생광산: 남의 건물 위
	if (p.faction === 'lantids' && ore >= 1 && cr >= 2 && getStructureCount(game, pid, 'mine') < BUILDING_LIMITS.mine) {
		for (const t of game.map) {
			if (!t.ownerId || t.ownerId === pid || !t.structure || (t as any).parasiticMine || SHIP_TYPES.has(t.type as string)) continue;
			if (pendingStepsForbidMine(game, pid, t as any)) continue;
			if (minDist(anchors, t) > reach) continue;
			out.push({ type: 'build_mine', params: { tileId: t.id } });
		}
	}
	// 가이아포머 배치: 빈 트랜스딤
	if (getEffectiveGaiaformers(p) > 0) {
		for (const t of game.map) {
			if (t.type !== 'transdim' || t.ownerId || t.hasGaiaformer) continue;
			const d = minDist(anchors, t); if (d > reach) continue;
			out.push({ type: 'place_gaiaformer', params: { tileId: t.id, qicUsed: Math.max(0, Math.ceil((d - range) / 2)) } });
		}
	}
	// 우주선 입장: 미입장 배, 필요 QIC
	const entered: string[] = p.spaceshipsEntered ?? [];
	for (const t of game.map) {
		if (!SHIP_TYPES.has(t.type as string) || entered.includes(t.id)) continue;
		const d = minDist(anchors, t);
		const need = Math.max(0, Math.ceil((d - range) / 2)); // range = 연구 사거리 + 이번 턴 활성 보너스
		// 보너스 타일 +3은 켠 뒤(rangeBonusActive) 표시를 붙여야 서버가 사거리에 넣는다(executeEnterSpaceship)
		if (need <= qic) out.push({ type: 'enter_spaceship', params: { tileId: t.id, useRangeBonus: !!p.rangeBonusActive, qicToUse: need } } as any);
	}
	return out;
}

/** 메인 액션 전: 일반 턴의 모든 의사-합법 수 */
function mainActionMoves(game: ServerGameState, pid: string): BotAction[] {
	const p: any = game.players[pid];
	const out: BotAction[] = [];
	const ore = p.ore ?? 0, cr = p.credits ?? 0, qic = p.qic ?? 0, k = p.knowledge ?? 0;
	const p1 = p.power1 ?? 0, p2 = p.power2 ?? 0, p3 = p.power3 ?? 0;
	const anchors = myAnchors(game, pid);
	// [사용자 2026-12-31] 우주선 기술 'Nav+1'(navigationBonus)이 빠져 우주선 입장·포머 배치에 QIC를 더 내거나 갈 수 있는 칸을 놓쳤다 → 서버와 같은 공용 식
	const range = getEffectiveBaseRange(p);
	const reach = range + 2 * (qic + (p.faction === 'bal_tak' ? (p.gaiaformers ?? 0) : 0));

	out.push(...rangeActionMoves(game, pid)); // 광산·기생·포머 배치·우주선 입장
	// 업그레이드
	for (const t of game.map) {
		if (t.ownerId !== pid || !t.structure) continue;
		const targets = t.structure === 'mine' ? ['trading_station']
			: t.structure === 'trading_station' ? ['research_lab', 'planetary_institute', 'academy_left', 'academy_right'] // 교역소→아카데미는 매드안드로이드만(판정 함수가 거른다)
			: t.structure === 'research_lab' ? ['academy_left', 'academy_right', 'planetary_institute'] : [];
		for (const target of targets) if (!upgradeRejectReason(game, pid, t.id, target)) out.push({ type: 'upgrade_structure', params: { tileId: t.id, target } });
	}
	// 연구
	for (const tr of TRACKS) if (!researchRejectReason(game, pid, tr)) out.push({ type: 'advance_research', params: { trackId: tr } });
	out.push(...nevlasFueledResearch(game, pid));
	// 파워 액션(번으로 채울 수 있는 만큼까지 허용 — 번은 프리액션 수로 따로 있지만 서버가 자동 번하지 않으므로 p3 기준)
	for (const a of (game.powerActions ?? []) as any[]) {
		if (a.isUsed) continue;
		const brain3 = p.faction === 'taklons' && p.brainStoneBowl === 3 && !p.brainStoneInGaia ? 3 : 0; // 브레인스톤 = 3파워
		// 네블라스 의회: 그릇3 토큰 1개 = 파워 2 → 토큰 소모 절반(올림)
		const nevPI = p.faction === 'nevlas' && game.map.some(t => t.ownerId === pid && t.structure === 'planetary_institute');
		const tokCost = nevPI ? Math.ceil(a.cost / 2) : a.cost;
		if (a.costType === 'qic' ? qic >= a.cost : p3 + brain3 >= tokCost) out.push({ type: 'use_power_action', params: { actionId: a.id } });
		if (p.faction === 'taklons' && a.costType !== 'qic' && p3 + brain3 >= a.cost) out.push({ type: 'use_power_action', params: { actionId: a.id, useBrain: true } });
	}
	// 기술 액션 타일
	for (const tid of (p.techTiles ?? []) as string[]) if (!techActionRejectReason(game, pid, tid)) out.push({ type: 'use_tech_action', params: { tileId: tid } });
	// 종족·아카데미 특수 액션(서버가 사용 여부·조건 판정)
	const hasPI = game.map.some(t => t.ownerId === pid && t.structure === 'planetary_institute');
	const specials: string[] = [];
	if (game.map.some(t => t.ownerId === pid && t.structure === 'academy' && (t as any).academyType === 'right')) specials.push('academy-qic');
	if (p.faction === 'gleens') specials.push('gleens-2nav');
	if (p.faction === 'space_giants') specials.push('space_giants-2tf');
	if (p.tinkeroidRoundSpecialId) specials.push(p.tinkeroidRoundSpecialId);
	for (const id of specials) if (!(p.usedSpecialActions ?? []).includes(id)) out.push({ type: 'use_special_action', params: { actionId: id } });
	if (p.faction === 'bescods' && !(p.usedSpecialActions ?? []).includes('bescods-advance-lowest')) out.push({ type: 'bescods_advance_lowest', params: {} });
	if (p.faction === 'ambas' && hasPI && !(p.usedSpecialActions ?? []).includes('ambas-swap-pi-mine')) {
		for (const t of game.map) if (t.ownerId === pid && t.structure === 'mine') out.push({ type: 'ambas_swap_pi_mine', params: { mineTileId: t.id } });
	}
	if (p.faction === 'firaks' && hasPI && !(p.usedSpecialActions ?? []).some((x: string) => /firaks/.test(x))) {
		for (const t of game.map) if (t.ownerId === pid && t.structure === 'research_lab') for (const tr of TRACKS) out.push({ type: 'firaks_downgrade', params: { tileId: t.id, trackId: tr } });
	}
	if (p.faction === 'ivits') {
		for (const t of game.map) {
			if (t.type !== 'space' || t.ownerId || (t as any).spaceStation) continue;
			if (minDist(anchors, t) > reach) continue;
			out.push({ type: 'place_ivits_space_station', params: { tileId: t.id } });
		}
	}
	// 보너스 타일 액션
	const bonus = ALL_BONUS_TILES.find(b => b.id === p.bonusTile);
	if (bonus?.specialAction && !p.usedBonusAction) out.push({ type: 'use_bonus_action', params: { actionId: bonus.specialAction } });
	const entered: string[] = p.spaceshipsEntered ?? [];
	// 우주선 액션: 탑승한 배의 1~3번, 업글형(트왈 #2 TS→랩, 리벨 #2 광산→TS)은 대상 타일별
	for (const sid of entered) {
		const t = game.map.find(x => x.id === sid); if (!t) continue;
		const used: number[] = (game as any).spaceships?.[sid]?.usedActionIndices ?? [];
		for (const idx of [1, 2, 3]) {
			if (used.includes(idx)) continue;
			if (idx === 2 && (t.type === 'ship_twilight' || t.type === 'ship_rebellion')) {
				const from = t.type === 'ship_twilight' ? 'trading_station' : 'mine';
				for (const x of game.map) if (x.ownerId === pid && x.structure === from) out.push({ type: 'use_ship_action', params: { shipTileId: sid, actionIndex: idx, targetTileId: x.id } });
			} else out.push({ type: 'use_ship_action', params: { shipTileId: sid, actionIndex: idx } });
		}
	}
	// 트왈라잇 인공물
	const slots = (game as any).twilightArtifactSlots ?? [];
	const onTwilight = entered.some(id => game.map.find(x => x.id === id)?.type === 'ship_twilight');
	if (onTwilight && slots.some((s: any) => s != null) && p1 + p2 + p3 >= 6) {
		for (const s of slots) if (s != null) out.push({ type: 'take_twilight_artifact', params: { artifactId: typeof s === 'string' ? s : s.id } });
	}
	// 하드시 할라 의회 / 발타크 포머→QIC
	if (p.faction === 'hadsch_hallas' && hasPI) for (const id of (cr >= 4 ? ['hh-4c-1qic', 'hh-3c-1o', 'hh-4c-1k'] : cr >= 3 ? ['hh-3c-1o'] : [])) out.push({ type: 'use_hadsch_hallas_pi_action', params: { actionId: id } });
	// 연방(기하 탐색은 플래너 재사용 — 상위 8개). 생성 시간의 90%라 결과를 보드 키로 캐시(탐색 형제 노드는 보드가 같은 경우가 많음).
	// [ai2 2026-10-13] 보상도 정책이 고르도록: 플래너는 모양마다 보상을 1개(봇 점수 최고)만 붙이므로, 최상위 모양에
	//   받을 수 있는 보상 전부를 변형으로 추가한다(사람 연방 보상 선택 학습·탐색용).
	const feds = federationMoves(game, pid);
	const fedSeen = new Set<string>();
	for (const fed of feds) { out.push({ type: 'form_federation', params: fed } as any); fedSeen.add(`${fed.rewardId}|${[...fed.selectedPlanetIds].sort().join(',')}|${[...fed.selectedHexIds].sort().join(',')}`); }
	if (feds.length) {
		let rewards: string[] = [];
		try { rewards = (FederationPlanner as any).getAvailableRewardIds(game, pid) ?? []; } catch { rewards = []; }
		const geoSeen = new Set<string>();
		for (const fed of feds) {
			const geo = `${[...fed.selectedPlanetIds].sort().join(',')}|${[...fed.selectedHexIds].sort().join(',')}`;
			if (geoSeen.has(geo)) continue;
			geoSeen.add(geo);
			if (geoSeen.size > 1) break; // 중복 제거 키(moveKey)가 보상 id까지라 모양 하나만
			for (const rid of rewards) {
				if (fedSeen.has(`${rid}|${geo}`)) continue;
				fedSeen.add(`${rid}|${geo}`);
				out.push({ type: 'form_federation', params: { ...fed, rewardId: rid } } as any);
			}
		}
	}
	// 패스(보너스 타일별; R6은 보너스 없음)
	const bonuses = (game.availableBonusTiles ?? []) as any[];
	for (const b of bonuses) out.push({ type: 'pass_round', params: { bonusTileId: b.id } });
	if (!bonuses.length || (game.roundNumber ?? 1) >= 6) out.push({ type: 'pass_round', params: {} });
	return out;
}

/** 프리액션(턴 중 언제든): 변환·번·발타크 포머→QIC. 자원 하한만 필터. */
function freeActionMoves(game: ServerGameState, pid: string): BotAction[] {
	const p: any = game.players[pid];
	const out: BotAction[] = [];
	const ore = p.ore ?? 0, cr = p.credits ?? 0, qic = p.qic ?? 0, k = p.knowledge ?? 0, p2 = p.power2 ?? 0, p3 = p.power3 ?? 0;
	const need: Record<string, boolean> = {
		'1qic-to-1ore': qic >= 1, '1ore-to-1credit': ore >= 1, '1knowledge-to-1credit': k >= 1, '1power-to-1credit': p3 >= 1,
		'3power-to-1ore': p3 >= 3, '4power-to-1qic': p3 >= 4, '4power-to-1knowledge': p3 >= 4, '1ore-to-1token': ore >= 1,
		'2power-to-1ore-1credit': p3 >= 2 && p.faction === 'nevlas', '3power-to-2ore': p3 >= 3 && p.faction === 'nevlas',
		'1brain-to-3credit': p.faction === 'taklons' && p.brainStoneBowl === 3, '1power-to-1k-gaiaformer': p.faction === 'nevlas' && p3 >= 1, // 네블라스 전용(전엔 아이타로 잘못 적혀 네블라스가 못 썼다)
	};
	for (const t of CONVERT_TYPES) if (need[t]) out.push({ type: 'convert_resource', params: { type: t } });
	// 타클론: 파워 변환에 브레인스톤(3파워) 사용 변형
	if (p.faction === 'taklons' && p.brainStoneBowl === 3) for (const t of ['1power-to-1credit', '3power-to-1ore', '4power-to-1qic', '4power-to-1knowledge']) out.push({ type: 'convert_resource', params: { type: t, useBrain: true } });
	// [2026-10-22 사용자: 타클론 브레인 스톤 활용이 안 배워짐] 브레인이 2그릇이면 일반 토큰 1개로도 번(브레인+1 → 브레인 3그릇)이 된다
	//   (서버 executeBurnPower). 전엔 p2≥2만 후보라 토큰 1개 상황에서 이 수를 아예 못 뒀다 — 사람 타클론은 판당 ~12회 사용.
	const brainIn2 = p.faction === 'taklons' && p.brainStoneBowl === 2 && !p.brainStoneInGaia;
	if (p2 >= 2 || (brainIn2 && p2 >= 1)) out.push({ type: 'burn_power', params: brainIn2 ? { moveBrainToBowl3: true } : {} });
	if (p.faction === 'bal_tak' && (p.gaiaformers ?? 0) > 0) out.push({ type: 'bal_tak_gaiaformer_to_qic', params: {} });
	void cr;
	return out;
}

/**
 * [사용자 2026-12-31] 네블라스: 지식이 1~2 모자라면 3그릇 토큰을 그만큼 지식으로 바꾸고(1P→포머 칸+1K, 토큰은 다음 라운드에 돌아옴) 바로 연구하는 묶음 수.
 *   변환만 따로 후보로 두면 신경망이 거의 안 쓴다(재학습해도 496번 중 1번). 사람은 이 변환 뒤 연구 131번 중 115번이 지식 2~3에서 1~2만 채운 경우라
 *   같은 조건으로만 낸다(기존 봇 advanceResearchAction 과도 같은 조건). 쓸지 말지는 탐색이 다른 수와 비교해 정한다.
 */
function nevlasFueledResearch(game: ServerGameState, pid: string): BotAction[] {
	const p: any = game.players[pid];
	const k0 = p.knowledge, gap = 4 - (k0 ?? 0);
	if (p.faction !== 'nevlas' || gap < 1 || gap > 2 || (p.power3 ?? 0) < gap) return [];
	const preActions: BotAction[] = Array.from({ length: gap }, () => ({ type: 'convert_resource' as const, params: { type: '1power-to-1k-gaiaformer' } }));
	p.knowledge = 4; // 변환 뒤 상태로 판정(지식 말고 다른 거부 사유는 그대로)
	try {
		return TRACKS.filter(tr => !researchRejectReason(game, pid, tr)).map(tr => ({ type: 'advance_research', params: { trackId: tr }, preActions } as BotAction));
	} finally { p.knowledge = k0; }
}

/** 테라포밍 스텝(삽)을 사는 수인가 — 받는 스텝 수·드는 돈·메인 액션 소모 여부. 아니면 null. */
export function stepPurchase(game: ServerGameState, pid: string, m: BotAction): { steps: number; credits: number; main: boolean } | null {
	const q: any = m.params ?? {};
	if (m.type === 'use_power_action') return q.actionId === 'gain-1-step' ? { steps: 1, credits: 0, main: true } : q.actionId === 'gain-2-steps' ? { steps: 2, credits: 0, main: true } : null;
	if (m.type === 'use_bonus_action') return q.actionId === 'terraform_step' ? { steps: 1, credits: 0, main: false } : null;
	if (m.type === 'use_special_action') return q.actionId === 'space_giants-2tf' ? { steps: 2, credits: 0, main: false }
		: q.actionId === 'tinkeroid-1tf-mine' ? { steps: 1, credits: 0, main: false } : q.actionId === 'tinkeroid-3tf-mine' ? { steps: 3, credits: 0, main: false } : null;
	if (m.type === 'use_ship_action' && q.actionIndex === 3 && game.map.find(t => t.id === q.shipTileId)?.type === 'ship_tf_mars') return { steps: 1, credits: 3, main: false };
	return null;
}

/**
 * [사용자 제보 2026-12-31 "2삽 파워 액션 하고 광산 안 짓고 턴이 넘어감"] 삽을 산 직후 자원으로 실제 광산을 지을 칸이 있는가.
 *   신경망 봇은 지을 곳(광석·돈·사거리·맞는 행성)이 없어도 삽을 사서 버렸다(2026-10~12 실전: 파워 액션 삽 699건 중 44건, TF마스 3C는 31%).
 *   뒤이은 건설을 맡는 코드와 같은 판정을 쓴다 — 파워 액션은 메인 액션을 소모해 기존 봇(findBuildActionsWithPendingSteps)이 짓고,
 *   나머지(보너스·TF마스·종족 특수)는 신경망이 mineMoves에서 이어 짓는다. 변환이 필요하면 변환(프리 액션)을 먼저 한 뒤 후보로 열린다.
 */
function canUseSteps(game: ServerGameState, pid: string, buy: { steps: number; credits: number; main: boolean }): boolean {
	const p: any = game.players[pid];
	const steps0 = p.pendingTerraformSteps, cr0 = p.credits;
	p.pendingTerraformSteps = (steps0 ?? 0) + buy.steps;
	p.credits = (cr0 ?? 0) - buy.credits;
	try {
		return (buy.main ? (BotLogic as any).findBuildActionsWithPendingSteps(game, pid) : mineMoves(game, pid, { cashQicOnly: true })).length > 0;
	} finally { p.pendingTerraformSteps = steps0; p.credits = cr0; }
}

type RangeFlag = 'tempRangeBonus' | 'rangeBonusActive' | 'gleensNavBonusActive';
/** 사거리 보너스를 켜는 수인가 — 켜지는 표시와 드는 지식. 아니면 null. */
export function rangePurchase(game: ServerGameState, m: BotAction): { flag: RangeFlag; knowledge: number } | null {
	const q: any = m.params ?? {};
	if (m.type === 'use_bonus_action' && q.actionId === 'range_3') return { flag: 'rangeBonusActive', knowledge: 0 };
	if (m.type === 'use_special_action' && q.actionId === 'gleens-2nav') return { flag: 'gleensNavBonusActive', knowledge: 0 };
	if (m.type === 'use_ship_action' && q.actionIndex === 3 && game.map.find(t => t.id === q.shipTileId)?.type === 'ship_twilight') return { flag: 'tempRangeBonus', knowledge: 1 };
	return null;
}

/**
 * 켜 둔 사거리 보너스가 실제로 쓸모 있는 수: 광산(기생 포함)·포머 배치·우주선 입장 중, 지금 자원으로 바로 둘 수 있고
 *   보너스 덕에 드는 QIC가 줄어드는 것(= 보너스 없이는 못 가거나 QIC를 더 내야 하는 칸).
 * [사용자 2026-12-31] 신경망 봇이 갈 곳을 안 보고 +3 사거리(트왈라잇 1K·보너스 타일)·글린 +2를 켜서 버렸다(2026-11~12 실전 202번 중 72번).
 */
function rangeBonusMoves(game: ServerGameState, pid: string, moves: BotAction[]): BotAction[] {
	const p: any = game.players[pid];
	const anchors = myAnchors(game, pid), qic = p.qic ?? 0;
	const withB = getEffectiveBaseRange(p), without = getRange(p.research?.navigation ?? 0) + (p.navigationBonus ?? 0);
	const needQ = (d: number, r: number) => Math.max(0, Math.ceil((d - r) / 2));
	const brain = p.faction === 'taklons' && p.brainStoneBowl != null && !p.brainStoneInGaia && !p.brainStoneSpent ? 1 : 0;
	const tokens = (p.power1 ?? 0) + (p.power2 ?? 0) + (p.power3 ?? 0);
	const gaia = p.research?.gaiaProject ?? 0;
	const formerOk = getEffectiveGaiaformers(p) > 0 && gaia >= 1 && tokens + brain >= (gaia >= 4 ? 3 : gaia >= 3 ? 4 : 6);
	const shipOk = (p.spaceshipsEntered ?? []).length < 3 && (p.score ?? 0) >= (p.faction === 'bal_tak' ? 7 : 5)
		&& !((p.faction === 'itars' || p.faction === 'nevlas') && tokens < 1) && !(p.faction === 'taklons' && p.brainStoneInGaia);
	const nowMines = new Set(mineMoves(game, pid, { cashQicOnly: true }).map(m => (m.params as any).tileId));
	return moves.filter(m => {
		if (m.type === 'place_gaiaformer' ? !formerOk : m.type === 'enter_spaceship' ? !shipOk : m.type !== 'build_mine') return false;
		const t = game.map.find(x => x.id === (m.params as any).tileId);
		if (!t || t.hasGaiaformer) return false; // 내 포머 칸 광산은 사거리 비용이 없다
		if (m.type === 'build_mine' && !t.ownerId && !nowMines.has(t.id)) return false;
		const d = minDist(anchors, t);
		return needQ(d, withB) <= qic && needQ(d, withB) < needQ(d, without);
	});
}

/** 사거리 보너스를 켜면 바로 쓸 곳이 있는가(켠 상태를 잠깐 만들어 같은 후보로 판정) */
function canUseRange(game: ServerGameState, pid: string, buy: { flag: RangeFlag; knowledge: number }): boolean {
	const p: any = game.players[pid];
	if ((p.knowledge ?? 0) < buy.knowledge || hasActiveRangeBonus(p) || (p.pendingTerraformSteps ?? 0) > 0) return false; // 겹쳐 켜기·삽 든 상태는 사람도 불가
	const flag0 = p[buy.flag];
	p[buy.flag] = true;
	try { return rangeBonusMoves(game, pid, rangeActionMoves(game, pid)).length > 0; } finally { p[buy.flag] = flag0; }
}

/** 현재 차례 플레이어의 의사-합법 수 전체(메인 전: 메인 액션+프리액션 / 메인 후: end_turn+프리액션).
 *  allowWastedSteps: 쓸 곳 없는 삽·사거리 보너스 구매도 후보에 남긴다 — 사람이 실제로 둔 수를 라벨로 찾는 학습 데이터·커버리지 점검용. */
export function generateMoves(game: ServerGameState, pid: string, opts: { freeActions?: boolean; allowWastedSteps?: boolean } = {}): BotAction[] {
	if (game.currentPhase !== 'main') return [];
	if (game.turnOrder[game.currentPlayerIndex] !== pid || game.players[pid]?.hasPassed) return [];
	let moves = game.hasDoneMainAction ? [{ type: 'end_turn', params: {} } as BotAction] : mainActionMoves(game, pid);
	// [2026-11-15] 테라포밍 스텝을 받는 특수 액션(우주 거인 +2·팅커로이드) 뒤엔 그 스텝으로 광산을 짓는 게 같은 액션의 나머지 —
	//   지을 곳이 있으면 광산만 후보(다른 메인 액션은 스텝을 버린다). 실전 기오덴 판: 신경망이 +2 스텝 뒤 광산 없이 패스.
	if (!game.hasDoneMainAction && ((game.players[pid] as any)?.pendingTerraformSteps ?? 0) > 0) {
		const mines = moves.filter(m => m.type === 'build_mine');
		// [2026-12-31] 변환(프리 액션)도 막는다 — 삽을 산 뒤 광석을 토큰으로 바꿔 못 짓게 되던 문제. 변환이 필요하면 삽을 사기 전에 한다.
		//   변환해야만 지을 수 있는 상태(발타크 포머→QIC 등)면 변환을 남긴다.
		const now = opts.allowWastedSteps ? [] : mineMoves(game, pid, { cashQicOnly: true });
		if (now.length) return now;
		if (mines.length) moves = mines;
	}
	if (!game.hasDoneMainAction && !opts.allowWastedSteps) {
		// 사거리 보너스를 켠 상태: 그 보너스가 쓸모 있는 칸이 있으면 그 수만(사람은 서버가 다른 메인 액션을 막는다)
		if (hasActiveRangeBonus(game.players[pid])) { const use = rangeBonusMoves(game, pid, moves); if (use.length) return use; }
		const memo = new Map<string, boolean>();
		moves = moves.filter(m => {
			const rb = rangePurchase(game, m); if (rb) return canUseRange(game, pid, rb);
			const buy = stepPurchase(game, pid, m); if (!buy) return true;
			const key = `${buy.steps}|${buy.credits}|${buy.main}`;
			let ok = memo.get(key); if (ok === undefined) memo.set(key, ok = canUseSteps(game, pid, buy));
			return ok;
		});
	}
	if (opts.freeActions !== false) moves.push(...freeActionMoves(game, pid));
	const seen = new Set<string>(); const outM: BotAction[] = [];
	for (const m of moves) { const key = moveKey(m); if (!seen.has(key)) { seen.add(key); outM.push(m); } }
	return outM;
}

/** 진짜 합법 판정: 복제본에 서버 규칙으로 적용해 본다(탐색이 노드를 펼칠 때만 호출 — 지연 검증). 적용된 복제본도 돌려준다. */
export async function tryApply(game: ServerGameState, pid: string, m: BotAction): Promise<ServerGameState | null> {
	stripHeavy(game);
	const s = StateCloner.cloneGameStateForSimulation(game) as any;
	s.simulation = true; s.headless = (game as any).headless; s.botCanceled = (game as any).botCanceled;
	try { return (await BotLogic.performAction(io, s, m, pid)) ? s : null; } catch { return null; }
}

/**
 * 턴 중 보류 선택(기술 타일·이클립스 연구·잊혀진 행성·TF마스 가이아·트왈 연방 보상·트랙 전진·고급 타일 커버·
 * 이클립스 소행성·보류된 광산 건설)의 선택지. 해당 플레이어가 지금 내야 할 보류가 없으면 null.
 * 수익 순서·팅커로이드·테란 의회·아이타 교환은 아직 구동기 자동 해소(전용 실행 함수가 봇용뿐).
 */
export function generatePendingOptions(game: ServerGameState, pid: string): { key: string; options: BotAction[] } | null {
	const g: any = game; const p: any = game.players[pid];
	if (!p) return null;
	const owns = (k: string) => g[k]?.playerId === pid;
	if (owns('pendingTechTileSelection')) {
		const opts: BotAction[] = [];
		const owned = new Set<string>(p.techTiles ?? []);
		const tracksFor = (tr: ResearchTrack | null) => (tr ? [tr] : TRACKS);
		const push = (techTileId: string, tr: ResearchTrack | null) => {
			for (const t of tracksFor(tr)) {
				opts.push({ type: 'select_tech_tile', params: { techTileId, trackId: t, advanceToLevel5: false } });
				if ((p.research?.[t] ?? 0) === 4) opts.push({ type: 'select_tech_tile', params: { techTileId, trackId: t, advanceToLevel5: true } });
			}
		};
		for (const [tr, val] of Object.entries(g.techTilesByTrack ?? {})) {
			const first = (Array.isArray(val) ? val : [val]).find((x: any) => x?.id);
			if (first && !owned.has((first as any).id)) push((first as any).id, tr as ResearchTrack);
		}
		for (const t of (g.techTilesPool ?? []) as any[]) if (t?.id && !owned.has(t.id)) push(t.id, null);
		for (const id of (g.availableShipTechTileIds ?? []) as string[]) if (!owned.has(id) && SHIP_TECH_TILES.some(x => x.id === id)) push(id, null);
		if (getFederationEntries(p).some((f: any) => f.isGreen !== false)) {
			for (const [tr, adv] of Object.entries(g.advancedTechTilesByTrack ?? {})) {
				if ((adv as any)?.id && !owned.has((adv as any).id) && (p.research?.[tr] ?? 0) >= 4) opts.push({ type: 'select_advanced_tech_tile', params: { advancedTileId: (adv as any).id, trackId: tr } });
			}
		}
		return { key: 'techTile', options: opts };
	}
	if (owns('pendingAdvancedTechCover')) {
		const covered = new Set<string>(p.coveredTechTiles ?? []);
		return { key: 'advTechCover', options: (p.techTiles ?? []).filter((t: string) => !t.startsWith('adv-') && !covered.has(t)).map((t: string) => ({ type: 'cover_advanced_tech_tile', params: { coverTileId: t } })) };
	}
	if (owns('pendingShipTechTrackAdvance') || owns('pendingAdvancedTechTrackAdvance')) {
		return { key: owns('pendingShipTechTrackAdvance') ? 'shipTechTrack' : 'advTechTrack', options: TRACKS.filter(t => (p.research?.[t] ?? 0) < 5).map(t => ({ type: 'advance_tech', params: { trackId: t } })) };
	}
	if (owns('pendingEclipseResearch')) return { key: 'eclipseResearch', options: TRACKS.filter(t => (p.research?.[t] ?? 0) < 5).map(t => ({ type: 'eclipse_advance_track', params: { trackId: t } })) };
	if (owns('pendingEclipseAsteroidMine')) return { key: 'eclipseAsteroid', options: getLegalEclipseAsteroidMineTileIds(game, pid).map(id => ({ type: 'eclipse_build_asteroid_mine', params: { tileId: id } })) };
	if (owns('pendingTwilightFederation')) return { key: 'twilightFed', options: getFederationEntries(p).map((f: any) => ({ type: 'confirm_twilight_federation', params: { rewardId: f.rewardId } })) };
	if (owns('pendingLostPlanet')) {
		const anchors = myAnchors(game, pid);
		const range = getRange(p.research?.navigation ?? 0) + (p.navigationBonus ?? 0); // 임시 사거리 보너스는 잊혀진 행성에 안 쓰인다(서버 동일)
		const opts: BotAction[] = [];
		for (const t of game.map) {
			if ((t.type !== 'space' && t.type !== 'deep_space') || t.ownerId || (t as any).spaceStation) continue;
			const d = minDist(anchors, t); const need = Math.max(0, Math.ceil((d - range) / 2));
			if (need <= (p.qic ?? 0)) opts.push({ type: 'place_lost_planet', params: { tileId: t.id, qicToSpend: need } });
		}
		return { key: 'lostPlanet', options: opts };
	}
	if (owns('pendingTFMarsGaiaProject')) {
		const anchors = myAnchors(game, pid);
		const range = getEffectiveBaseRange(p);
		const opts: BotAction[] = [{ type: 'skip_tfmars_gaia_project', params: {} }];
		for (const t of game.map) {
			if (t.type !== 'transdim' || t.ownerId || t.hasGaiaformer) continue;
			const d = minDist(anchors, t); const need = Math.max(0, Math.ceil((d - range) / 2));
			if (need <= (p.qic ?? 0)) opts.push({ type: 'place_gaiaformer', params: { tileId: t.id, qicUsed: need } });
		}
		return { key: 'tfMarsGaia', options: opts };
	}
	// 메인 뒤 보류된 광산(우주선 기술 2TF+광산·연방 무료 광산·테라포밍 스텝): 광산 수 + 건너뛰기
	if (game.hasDoneMainAction && game.turnOrder[game.currentPlayerIndex] === pid
		&& (owns('pendingShipTechMine') || owns('pendingSpaceshipFedMine') || (p.pendingTerraformSteps ?? 0) > 0)) {
		const opts = mineMoves(game, pid);
		if (owns('pendingShipTechMine')) opts.push({ type: 'skip_ship_tech_mine', params: {} });
		return { key: 'pendingMine', options: opts };
	}
	return null;
}
