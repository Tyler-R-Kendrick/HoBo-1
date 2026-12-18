import { fromJsonString, toJson } from "@bufbuild/protobuf";
import { foldBudgetSignals } from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { BudgetSignalSchema } from "../src/_generated/ci_pb.js";
import {
	ciBudgetIdentity,
	ciBudgetSignalKey,
	ciBudgetSignalUpdate,
	scopedBudgetSignalUpdate,
} from "../src/policy.js";

function signalRefusal<E>(error: E) {
	if (
		error instanceof Error &&
		error.message === "unsupported CI budget signal transition"
	)
		return "unsupported transition";
	return error instanceof Error &&
		/budget (signal|scope identity|threshold signal)|CI signal requires/.test(
			error.message,
		)
		? "refused"
		: "unexpected failure";
}

const history = fc.record({
	entries: fc.array(fc.integer({ min: -150, max: 150 }), { maxLength: 10 }),
	cap: fc.constantFrom(0, 0.000001, 100, 200),
	fraction: fc.constantFrom(0.000001, 0.25, 0.5, 0.75, 1),
	change: fc.constantFrom(
		"none",
		"tenant",
		"period",
		"revision",
		"budget",
		"cap",
		"unscoped",
		"threshold",
		"state",
		"key",
		"digest",
	),
});
const scope = {
	tenantId: "tenant",
	budgetId: "ci",
	periodId: "period",
	policyRevision: "r1",
};
const law = "scoped threshold history";
oracleProperty({
	id: "scoped-budget-signals",
	owns: [
		"src/policy.ts#signalWatermarkKey",
		"src/policy.ts#ciBudgetSignalKey",
		"src/policy.ts#ciBudgetSignalUpdate",
	],
	law: {
		statement:
			"Each active threshold has one reset and one ordered transition per crossing. Replayed accounting emits no duplicate facts. A signal with foreign scope, altered cap or inconsistent threshold evidence cannot change eligibility.",
		authority:
			"docs/design/shared-budget-policy.md, Signals, observations and replay",
		limits:
			"Checks Broker accounting and the CI wire projection. HTTP authentication and transactional persistence are tested at the hosted control boundary.",
	},
	histories: {
		arbitrary: history,
		fixedSeeds: [37401],
		runs: 80,
		bases: 1,
		states: [
			"recovered and crossed again",
			"delayed prior period",
			"sub-nanodollar threshold",
		],
		constructed: [
			{
				name: "zero spend below a positive threshold",
				enters: ["sub-nanodollar threshold"],
				build: (h) => ({
					...h,
					cap: 0.000001,
					fraction: 0.000001,
					change: "none",
					entries: [0],
				}),
			},
			{
				name: "threshold equality and replay",
				enters: ["recovered and crossed again"],
				build: (h) => ({
					...h,
					cap: 100,
					fraction: 0.5,
					change: "none",
					entries: [50, 0, -1, 1],
				}),
			},
			{
				name: "previous period recovery",
				enters: ["delayed prior period"],
				build: (h) => ({
					...h,
					cap: 100,
					fraction: 1,
					change: "period",
					entries: [100, -100],
				}),
			},
		],
	},
	model(h) {
		let balance = 0;
		let crossed = h.cap === 0;
		const states = [crossed];
		for (const entry of h.entries) {
			balance += entry;
			const next = balance >= h.cap * h.fraction;
			if (next !== crossed) states.push(next);
			crossed = next;
		}
		const key = `broker:v2:["tenant","ci","period","r1"]:${h.fraction}`;
		return {
			lookup: key,
			updates: states.map((state, i) =>
				h.change === "none"
					? { key, crossed: state, watermark: i + 1 }
					: "refused",
			),
			reemitted: 0,
		};
	},
	driver(h, observe) {
		const identity = {
			tenantId: h.change === "tenant" ? "other" : scope.tenantId,
			budgetId: h.change === "budget" ? "other" : scope.budgetId,
			periodId: h.change === "period" ? "previous" : scope.periodId,
			policyRevision: h.change === "revision" ? "old" : scope.policyRevision,
		};
		const entries = h.entries.map((amount) =>
			amount < 0
				? {
						type: "budget.CreditApplied",
						data: { ...identity, amountUsd: -amount },
					}
				: {
						type: "meter.UsageRecorded",
						data: { ...identity, costUsd: amount },
					},
		);
		const producerPolicy = {
			identity,
			budgetUsd: h.cap,
			thresholds: [h.fraction],
		};
		const { signals } = foldBudgetSignals(entries, producerPolicy);
		const policy = {
			tenantId: scope.tenantId,
			budgetPolicy: {
				schemaVersion: "hobo.budget-policy/v1",
				tenantId: scope.tenantId,
				budgetId: scope.budgetId,
				periodId: scope.periodId,
				revision: scope.policyRevision,
				workloads: ["ci"],
				currency: "USD",
				objective: "min-cost",
				enforcement: "conservative",
				periodKind: "manual",
				limitMicros: h.cap * 1_000_000 + (h.change === "cap" ? 1 : 0),
				constraints: [],
			},
		};
		const updates = signals.map((fact) => {
			const signal = fromJsonString(BudgetSignalSchema, JSON.stringify(fact));
			if (!signal.data) throw new Error("Broker emitted a signal without data");
			switch (h.change) {
				case "unscoped":
					delete signal.data.identity;
					break;
				case "threshold":
					signal.data.thresholdUsd++;
					break;
				case "state":
					signal.data.crossed = !signal.data.crossed;
					break;
				case "key":
					signal.data.signalKey += ":foreign";
					break;
				case "digest":
					signal.data.policyDigest = "";
					break;
			}
			try {
				return ciBudgetSignalUpdate(signal, policy);
			} catch (error) {
				return signalRefusal(error);
			}
		});
		const replay = foldBudgetSignals([...entries, ...signals], producerPolicy);
		let lookup: string;
		try {
			lookup = ciBudgetSignalKey(policy, h.fraction);
		} catch (error) {
			lookup = signalRefusal(error);
		}
		observe("projected", { lookup, updates, reemitted: replay.signals.length });
	},
	reached(h, _trace, expected) {
		if (
			h.change === "none" &&
			h.cap === 0.000001 &&
			h.fraction === 0.000001 &&
			h.entries.length === 1 &&
			h.entries[0] === 0 &&
			expected.updates.length === 1
		)
			return ["sub-nanodollar threshold"];
		if (h.change === "period" && expected.updates.length > 2)
			return ["delayed prior period"];
		return h.change === "none" && expected.updates.length >= 4
			? ["recovered and crossed again"]
			: [];
	},
	check(_h, trace, expected) {
		return differs("projected", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "duplicate fact on replay",
			law,
			history: { constructed: "threshold equality and replay" },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { ...(t.value instanceof Object && t.value), reemitted: 1 },
				})),
		},
	],
});

const identityLaw = "active financial identity";
const periodKinds = ["unscoped", "manual", "fixed-window"] as const;
const start = Date.parse("2026-10-01T00:00:00Z");
const end = Date.parse("2026-11-01T00:00:00Z");
const instants = [NaN, start - 1, start, start + 1, end - 1, end, end + 1];
const identityHistories = periodKinds.flatMap((kind) =>
	instants.map((at) => ({
		kind,
		at: Number.isFinite(at) ? new Date(at).toISOString() : "invalid",
	})),
);
function policyDocument(kind: (typeof periodKinds)[number]) {
	return {
		schemaVersion: "hobo.budget-policy/v1",
		tenantId: scope.tenantId,
		budgetId: scope.budgetId,
		periodId: scope.periodId,
		revision: scope.policyRevision,
		workloads: ["ci"],
		currency: "USD",
		objective: "min-cost",
		enforcement: "conservative",
		limitMicros: 100_000_000,
		constraints: [],
		periodKind: kind,
		...(kind === "fixed-window" && {
			periodStartsAtMs: start,
			periodEndsAtMs: end,
		}),
	};
}
oracleProperty({
	id: "ci-budget-scope-identity",
	owns: ["src/policy.ts#ciBudgetIdentity"],
	law: {
		statement:
			"A local account carries empty financial coordinates and cannot publish an authoritative threshold signal. Shared work pins all budget coordinates and policy content within the half-open period.",
		authority:
			"docs/design/shared-budget-policy.md, policy identity, financial periods, signals and replay",
		limits:
			"The generated accounting histories exercise transitions. These cases check the funding boundary and inclusive start and exclusive end against a known calendar.",
	},
	histories: identityHistories,
	label: (h) => `${h.kind} at ${h.at}`,
	model(h) {
		if (h.kind === "unscoped")
			return {
				budgetTenantId: "",
				budgetId: "",
				budgetPeriodId: "",
				budgetPolicyRevision: "",
				budgetPolicyDigest: "",
				canPublish: false,
			};
		const now = Date.parse(h.at);
		if (
			!Number.isFinite(now) ||
			(h.kind === "fixed-window" && (now < start || now >= end))
		)
			return "inactive";
		const document = policyDocument(h.kind);
		const content = Object.fromEntries(
			Object.entries(document).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		);
		return {
			budgetTenantId: scope.tenantId,
			budgetId: scope.budgetId,
			budgetPeriodId: scope.periodId,
			budgetPolicyRevision: scope.policyRevision,
			budgetPolicyDigest: JSON.stringify(content),
			canPublish: true,
		};
	},
	driver(h, observe) {
		const account =
			h.kind === "unscoped" ? {} : { budgetPolicy: policyDocument(h.kind) };
		let pinned: ReturnType<typeof ciBudgetIdentity>;
		try {
			pinned = ciBudgetIdentity(account, h.at);
		} catch (error) {
			observe(
				"identity",
				error instanceof Error &&
					error.message === "CI budget period is not active"
					? "inactive"
					: "unexpected failure",
			);
			return;
		}
		if (!pinned) {
			observe("identity", "missing identity");
			return;
		}
		const {
			budgetTenantId: tenantId,
			budgetId,
			budgetPeriodId: periodId,
			budgetPolicyRevision: policyRevision,
		} = pinned;
		let canPublish = true;
		try {
			const result = foldBudgetSignals([], {
				identity: { tenantId, budgetId, periodId, policyRevision },
				budgetUsd: 100,
			});
			canPublish = result.signals.length === 1;
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!error.message.includes("budget scope identity required")
			) {
				observe("identity", "unexpected publisher failure");
				return;
			}
			canPublish = false;
		}
		observe("identity", { ...pinned, canPublish });
	},
	check(_h, trace, expected) {
		return differs("identity", identityLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "accepting a signal without a budget",
			law: identityLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: {
						...(t.value instanceof Object && t.value),
						canPublish: true,
					},
				})),
		},
	],
});

const wireCases = [
	"crossed",
	"missing envelope",
	"no policy",
	"wrong policy cap",
	"foreign account",
	"tenant header",
	"unknown transition",
	"missing state",
	"negative cap",
	"nonfinite cap",
	"nonfinite spend",
	"nonfinite threshold",
	"zero fraction",
	"oversized fraction",
	"negative cycle",
	"last representable cycle",
	"overflowing watermark",
	"fractional cycle",
	"negative crossing",
	"equal recovery",
	"first edge recovers an open budget",
	"first edge crosses a zero budget",
	"reset after spend",
	"reset at cycle one",
	"reset crossed at zero cap",
	"reset open at positive cap",
] as const;
const wireLaw = "wire signal admission";
oracleProperty({
	id: "budget-signal-wire-admission",
	owns: ["src/policy.ts#signalScope", "src/policy.ts#ciBudgetSignalUpdate"],
	law: {
		statement:
			"Only valid scoped, numerically consistent Broker signals can update a threshold. Cycle zero initializes, and every accepted cycle has a representable positive uint32 watermark.",
		authority:
			"docs/design/shared-budget-policy.md, Signals, observations and replay; packages/internal/ci/data-models/ci.proto, routing_signal_cycles",
		limits:
			"The Station control loop has the expected scope, and the hosted relay also knows the active policy limit. Direct and policy-bound admission are tested at their respective boundaries.",
	},
	histories: [...wireCases],
	model(h) {
		if (h === "unknown transition")
			return {
				direct: "unsupported transition",
				policy: "unsupported transition",
			};
		const valid = [
			"crossed",
			"last representable cycle",
			"reset crossed at zero cap",
			"reset open at positive cap",
		].includes(h);
		const directOnly =
			h === "no policy" || h === "foreign account" || h === "wrong policy cap";
		const watermark =
			h === "last representable cycle"
				? 0xffff_ffff
				: h.startsWith("reset")
					? 1
					: 2;
		const accepted = {
			key: 'broker:v2:["tenant","ci","period","r1"]:1',
			watermark,
			crossed:
				h !== "reset open at positive cap" && h !== "last representable cycle",
		};
		return {
			direct: valid || directOnly ? accepted : "refused",
			policy: valid ? accepted : "refused",
		};
	},
	driver(h, observe) {
		const budget =
			h === "reset crossed at zero cap" ||
			h === "first edge crosses a zero budget"
				? 0
				: 100;
		const recovery =
			h === "equal recovery" ||
			h === "last representable cycle" ||
			h === "first edge recovers an open budget";
		const reset = h.startsWith("reset");
		const signal = fromJsonString(
			BudgetSignalSchema,
			JSON.stringify({
				type: reset
					? "budget.StateReset"
					: recovery
						? "budget.Recovered"
						: "budget.ThresholdCrossed",
				data: {
					identity: scope,
					tenantId: scope.tenantId,
					thresholdFraction: 1,
					budgetUsd: budget,
					thresholdUsd: budget,
					netSpentUsd: reset
						? 0
						: recovery && h !== "equal recovery"
							? budget - 1
							: budget,
					crossed: reset ? budget === 0 : !recovery,
					cycle: reset ? 0 : 1,
					policyDigest: "b".repeat(64),
				},
			}),
		);
		const d = signal.data;
		if (!d) throw new Error("invalid test fixture");
		switch (h) {
			case "missing envelope":
				delete signal.data;
				break;
			case "tenant header":
				d.tenantId = "foreign";
				break;
			case "unknown transition":
				signal.type = "budget.Unknown";
				break;
			case "missing state":
				delete d.crossed;
				break;
			case "negative cap":
				d.budgetUsd = d.thresholdUsd = -1;
				break;
			case "nonfinite cap":
				d.budgetUsd = d.thresholdUsd = Infinity;
				break;
			case "nonfinite spend":
				d.netSpentUsd = Infinity;
				break;
			case "nonfinite threshold":
				d.thresholdUsd = Infinity;
				break;
			case "zero fraction":
				d.thresholdFraction = d.thresholdUsd = 0;
				break;
			case "oversized fraction":
				d.thresholdFraction = 1.5;
				d.thresholdUsd = d.netSpentUsd = 150;
				break;
			case "negative cycle":
				d.cycle = -1;
				break;
			case "last representable cycle":
				d.cycle = 0xffff_fffe;
				break;
			case "overflowing watermark":
				d.cycle = 0xffff_ffff;
				break;
			case "fractional cycle":
				d.cycle = 1.5;
				break;
			case "negative crossing":
				d.netSpentUsd = -1;
				break;
			case "reset after spend":
				d.netSpentUsd = 1;
				break;
			case "reset at cycle one":
				d.cycle = 1;
				break;
		}
		const transition = reset ? "reset" : recovery ? "recovered" : "crossed";
		d.signalKey = `budget:v2:${encodeURIComponent('["tenant","ci","period","r1"]')}:${d.thresholdFraction}:${transition}:${d.cycle}`;
		const active = {
			tenantId: h === "foreign account" ? "foreign" : scope.tenantId,
			...(h !== "no policy" && {
				budgetPolicy: {
					...policyDocument("manual"),
					limitMicros: budget * 1_000_000 + (h === "wrong policy cap" ? 1 : 0),
				},
			}),
		};
		function admission(
			validate: () => ReturnType<typeof ciBudgetSignalUpdate>,
		) {
			try {
				return validate();
			} catch (error) {
				return signalRefusal(error);
			}
		}
		observe("admission", {
			direct: admission(() =>
				scopedBudgetSignalUpdate(
					toJson(BudgetSignalSchema, signal, { alwaysEmitImplicit: true }),
					scope,
				),
			),
			policy: admission(() => ciBudgetSignalUpdate(signal, active)),
		});
	},
	check(_h, trace, expected) {
		return differs("admission", wireLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "wrap the last watermark",
			law: wireLaw,
			history: { enumerated: wireCases.indexOf("last representable cycle") },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { direct: "refused", policy: "refused" },
				})),
		},
	],
});
