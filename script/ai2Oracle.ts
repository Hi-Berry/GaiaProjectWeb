/**
 * [ai2 2027-01-01] 대결용 굴려서 고르기 — server/ai2/rollout.ts(실전과 같은 코드)를 ai2Match 정책에 씌운다. horizon 0 = 끝까지(상한 시험).
 */
import { BotAction } from '../server/ai/bot';
import { FederationPlanner } from '../server/ai/federationPlanner';
import { Policy } from '../server/ai2/headlessDriver';
import { OnnxNet } from '../server/ai2/onnxNet';
import type { SearchReport } from '../server/ai2/puct';
import { rolloutSelect, RolloutOptions } from '../server/ai2/rollout';

export const newOracleStats = () => ({ decisions: 0, rolled: 0, rollouts: 0, changed: 0, gain: 0, ms: 0 });

export function oracle(models: string[], st: ReturnType<typeof newOracleStats>, opt: RolloutOptions & { valueModel: string }) {
	const nets = models.map(m => new OnnxNet(m)), vnet = opt.horizon ? new OnnxNet(opt.valueModel) : null;
	let rep: Parameters<SearchReport>[0] | null = null;
	return {
		onSearch: ((r) => { rep = r; }) as SearchReport,
		wrap: (base: Policy): Policy => async (game, d) => {
			rep = null;
			const pick: BotAction | null = await base(game, d);
			const r = rep as Parameters<SearchReport>[0] | null;
			if (!pick || !r || d.kind !== 'main') return pick;
			st.decisions++;
			const t0 = Date.now(); const prev = FederationPlanner.memo; FederationPlanner.memo = new Map();
			try {
				const x = await rolloutSelect(game, r, nets, vnet, opt);
				if (!x) return pick;
				st.rolled++; st.rollouts += x.rollouts; if (x.changed) { st.changed++; st.gain += x.gain; }
				return x.move;
			} finally { FederationPlanner.memo = prev; st.ms += Date.now() - t0; }
		},
	};
}
