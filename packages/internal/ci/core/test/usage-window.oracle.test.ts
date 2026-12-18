import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { validCiUsageWindow } from "../src/store.js";

const instants = [
	{ text: "2026-10-27T12:00:00Z", tick: 0 },
	{ text: "2026-10-27T12:00:00.000000001Z", tick: 1 },
	{ text: "2026-10-27T07:00:00.0000000010-05:00", tick: 1 },
	{ text: "2026-10-27T12:00:00.000010Z", tick: 10_000 },
	{ text: "2026-10-27T12:00:00.001Z", tick: 1_000_000 },
	{ text: "2026-10-27 12:00:00Z", tick: null },
	{ text: "2026-10-27", tick: null },
	{ text: "unknown", tick: null },
	{ text: "2026-10-27T12:00:01Z", tick: 1_000_000_000 },
];
const histories = instants.flatMap((admit) =>
	instants.flatMap((complete) =>
		instants.map((report) => ({ admit, complete, report })),
	),
);
const law = "only a timely provider receipt can settle";

oracleProperty({
	id: "provider-usage-window",
	owns: [
		"src/usage-time.ts#validCiUsageWindow",
		"src/usage-time.ts#ciUsageAtOrBefore",
	],
	law: {
		statement:
			"All three timestamps are ISO instants, and admission ≤ completion ≤ report, at the precision carried by the receipt.",
		authority:
			"packages/internal/ci/README.md, Apply routing and budgets, and the provider settlement contract",
		limits:
			"One provider receipt. Separate store oracles check the amounts charged and the parent journal.",
	},
	histories,
	label: ({ admit, complete, report }) =>
		[admit.text, complete.text, report.text].join(" → "),
	model: ({ admit, complete, report }) =>
		admit.tick !== null &&
		complete.tick !== null &&
		report.tick !== null &&
		admit.tick <= complete.tick &&
		complete.tick <= report.tick,
	driver({ admit, complete, report }, observe) {
		observe(
			"allowed",
			validCiUsageWindow(admit.text, complete.text, report.text),
		);
	},
	check(_history, trace, expected) {
		return differs("allowed", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "rounding a report up to its completion",
			law,
			history: {
				enumerated: histories.findIndex(
					({ admit, complete, report }) =>
						admit.tick === 0 && complete.tick === 1 && report.tick === 0,
				),
			},
			corrupt: (trace) => trace.map((entry) => ({ ...entry, value: true })),
		},
	],
});
