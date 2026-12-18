import type { CommercialRequest } from "../dist/index.js";
import { all, any, choose, decimal, equal, problem, sum } from "./terms.mts";

export function firstFailure(prior: string, bad: string, code: string) {
	return choose(bad, choose(equal(prior, "0"), code, prior), prior);
}
export function certifyAdmission(
	r: CommercialRequest,
	reason?: string,
	detail?: Error["cause"],
) {
	const p = problem();
	let result = "0";
	function reject(message: string, condition: string, source?: string) {
		const id = message === reason && source === detail ? "1" : "2";
		result = p.term(firstFailure(result, condition, id), "Int");
	}
	function unique(keys: string[]) {
		const sorted = keys.slice().sort();
		reject(
			"duplicate commercial identifier",
			any(sorted.slice(1).map((item, i) => String(item === sorted[i]))),
		);
	}
	unique(r.scenarios.map((s) => s.id));
	unique(r.plans.map((plan) => plan.id));
	unique((r.measurements ?? []).map((m) => m.id));
	const clock = r.scenarios[0].frames;
	for (const s of r.scenarios) {
		reject(
			"scenarios require a common decision clock",
			String(
				clock.length !== s.frames.length ||
					!clock.every((tick, i) => tick.at === s.frames[i]?.at),
			),
		);
	}
	reject(
		"scenario probabilities must sum to 10000",
		`(distinct ${sum(r.scenarios.map((s) => String(s.probabilityBps)))} 10000)`,
	);
	reject(
		"breach risk requires a budget",
		all(
			String(r.budget === undefined),
			String(r.breachBps !== undefined || r.objective === "breach"),
		),
	);
	reject(
		"unit objective requires an outcome measure",
		String(r.objective === "unit" && r.outcome === undefined),
	);
	for (const plan of r.plans) {
		const seen = new Set<string>();
		const repeated = plan.decisions.some((group) =>
			group.rules.some((rule) => {
				if (seen.has(rule.id)) return true;
				seen.add(rule.id);
				return false;
			}),
		);
		reject("duplicate commercial identifier", String(repeated));
		unique((plan.tariffs ?? []).map((rate) => rate.dimension));
		for (const group of plan.decisions) {
			for (const rule of group.rules) {
				reject(
					"empty pricing window",
					`(<= ${rule.expires ?? 4294967296} ${rule.starts ?? 0})`,
				);
				reject(
					"invalid repeating window",
					any([
						String(
							(rule.cycleSeconds === undefined) !==
								(rule.activeSeconds === undefined),
						),
						`(> ${rule.activeSeconds ?? 0} ${rule.cycleSeconds ?? 0})`,
					]),
				);
			}
		}
	}
	for (const scenario of r.scenarios) {
		const last = new Map<string, number>(),
			missing = new Map<string, number>();
		let previous = -1;
		for (const frame of scenario.frames) {
			reject(
				"frames must be strictly chronological",
				`(<= ${frame.at} ${decimal(previous)})`,
			);
			previous = frame.at;
			for (const s of frame.samples ?? []) {
				last.set(s.name, frame.at);
				if (s.key === undefined) missing.set(s.name, frame.at);
			}
			for (const m of r.measurements ?? []) {
				function present(index: Map<string, number>) {
					const stamp = index.get(m.source);
					return stamp === undefined
						? "false"
						: `(> ${stamp} (- ${frame.at} ${m.seconds ?? 1}))`;
				}
				const populated = present(last);
				reject(
					"percentile requires a rank and only applies to percentile meters",
					String(
						(m.aggregation === "percentile") !==
							(m.percentileBps !== undefined),
					),
				);
				if (m.multiple !== undefined)
					reject(
						"invalid rounding multiple",
						all(populated, equal(decimal(m.multiple), "0")),
					);
				else if (m.rounding !== undefined)
					reject("rounding requires a multiple", populated);
				if (m.aggregation === "unique")
					reject("missing identity for unique meter", present(missing));
				if (m.aggregation === "latest")
					reject("missing market observation", `(not ${populated})`, m.source);
				if (m.aggregation === "percentile")
					reject("empty percentile sample", `(not ${populated})`);
			}
		}
	}
	const expected = reason === undefined ? "0" : "1";
	p.check("admission exists", "true", "sat");
	p.check(
		"first commercial rejection",
		`(distinct ${result} ${expected})`,
		"unsat",
	);
	return p.prove();
}
