import { create } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import {
	AccountSchema,
	JobSchema,
	LeaseSchema,
	SandboxPricingSchema,
} from "../src/_generated/ci_pb.js";
import { ciLeasePolicyMeasurements, pinCiQueueDeadline } from "../src/store.js";

const held = [
	"reserved",
	"dispatching",
	"dispatched",
	"claiming",
	"running",
	"uncertain",
] as const;
const state = fc.constantFrom(...held, "completed", "cancelled");
const budgetCase = fc.record({
	shared: fc.boolean(),
	pipeline: fc.boolean(),
	runtime: fc.integer({ min: 1, max: 330 }),
	proxy: fc.constantFrom(null, false, true),
	proxyExtraMs: fc.integer({ min: 1, max: 10000 }),
	run: fc.integer({ min: 1, max: 6 }),
	attempt: fc.integer({ min: 1, max: 5 }),
	queueMs: fc.integer({ min: 0, max: 100000 }),
	neighbors: fc.array(
		fc.record({
			match: fc.constantFrom("same", "tenant", "budget", "period", "account"),
			state,
		}),
		{ maxLength: 10 },
	),
});
const law = "CI budget measurements";
oracleProperty({
	id: "ci-budget-measurements",
	owns: ["src/store.ts#ciLeasePolicyMeasurements"],
	law: {
		statement:
			"Every CI request reports its projected scoped active count, full reserved duration including required proxy time, queue age and demand attempt.",
		authority:
			"docs/design/shared-budget-policy.md, Extensible constraints; packages/internal/ci/README.md, Lease stores",
		limits:
			"Measures the CI partition and its input leases; admission and shared-ledger aggregation are separate.",
	},
	histories: {
		arbitrary: budgetCase,
		fixedSeeds: [1327],
		runs: 60,
		bases: 1,
		states: ["mixed financial scopes"],
		constructed: [
			{
				name: "uncertain work and overlapping accounts",
				enters: ["mixed financial scopes"],
				build: (h) => ({
					...h,
					neighbors: [
						{ match: "same", state: "uncertain" },
						{ match: "same", state: "completed" },
						{ match: "tenant", state: "running" },
						{ match: "budget", state: "reserved" },
						{ match: "period", state: "claiming" },
						{ match: "account", state: "running" },
					] as const,
				}),
			},
		],
	},
	model(h) {
		const active = h.neighbors.filter(
			(n) =>
				n.state !== "completed" &&
				n.state !== "cancelled" &&
				(h.shared
					? n.match === "same" || n.match === "account"
					: n.match !== "account"),
		).length;
		return [
			{ key: "work.concurrent", unit: "count", value: 1 + active },
			{
				key: "work.duration",
				unit: "ms",
				value: h.runtime * 60000 + (h.proxy ? h.proxyExtraMs : 0),
			},
			{ key: "ci.queue.duration", unit: "ms", value: h.queueMs },
			{
				key: "ci.attempts",
				unit: "count",
				value: h.pipeline ? h.attempt : h.attempt + h.run - 1,
			},
		].sort((a, b) => a.key.localeCompare(b.key));
	},
	driver(h, observe) {
		const lease = create(LeaseSchema, {
			id: "self",
			state: "running",
			accountId: "account",
			budgetTenantId: h.shared ? "tenant" : "",
			budgetId: h.shared ? "budget" : "",
			budgetPeriodId: h.shared ? "period" : "",
			reservedMinutes: h.runtime,
			pipelineId: h.pipeline ? "pipeline" : "",
			runAttempt: h.run,
			budgetAdmissionAttempt: h.attempt,
		});
		if (h.proxy !== null)
			lease.sandboxPricing = create(SandboxPricingSchema, {
				proxyVmRequired: h.proxy,
				proxyVmExtraMs: h.proxyExtraMs,
			});
		const neighbors = h.neighbors.map((n, i) =>
			create(LeaseSchema, {
				id: `other-${i}`,
				state: n.state,
				accountId: n.match === "account" ? "other" : lease.accountId,
				budgetId: n.match === "budget" ? "other" : lease.budgetId,
				budgetTenantId: n.match === "tenant" ? "other" : lease.budgetTenantId,
				budgetPeriodId: n.match === "period" ? "other" : lease.budgetPeriodId,
			}),
		);
		try {
			const values = ciLeasePolicyMeasurements(
				lease,
				[lease, ...neighbors],
				h.queueMs,
			);
			observe(
				"metrics",
				values && [...values].sort((a, b) => a.key.localeCompare(b.key)),
			);
		} catch (error) {
			observe(
				"metrics",
				error instanceof Error ? error.message : String(error),
			);
		}
	},
	reached(h) {
		return new Set(h.neighbors.map((n) => n.match)).size === 5
			? ["mixed financial scopes"]
			: [];
	},
	check(_h, trace, expected) {
		return differs("metrics", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "dropping concurrency from the policy request",
			law,
			history: { constructed: "uncertain work and overlapping accounts" },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: Array.isArray(t.value)
						? t.value.filter((x) => x.key !== "work.concurrent")
						: t.value,
				})),
		},
	],
});

const instant = 1793016000000;
const deadline = fc.constantFrom(
	"",
	"bad-date",
	...[-10, 0, 30, 100].map((ms) => new Date(instant + ms).toISOString()),
);
const deadlineLaw = "queue deadline never extends";
oracleProperty({
	id: "ci-queue-deadline",
	owns: ["src/store.ts#pinCiQueueDeadline"],
	law: {
		statement:
			"For every queued demand the earliest explicit, pinned or policy cutoff is returned, and unrepresentable cutoffs or invalid timestamps are refused.",
		authority:
			"packages/internal/ci/README.md, Apply routing and budgets; docs/design/shared-budget-policy.md, ci.queue.duration",
		limits:
			"One applicable queue-duration constraint. Eligibility at the cutoff is checked in the lease-store oracle.",
	},
	histories: {
		arbitrary: fc.record({
			receipt: fc.constantFrom(new Date(instant).toISOString(), "bad-receipt"),
			prior: fc.array(deadline, { maxLength: 4 }),
			declared: deadline,
			cap: fc.constantFrom(null, 0, 20, 1000, Number.MAX_SAFE_INTEGER),
		}),
		runs: 50,
		fixedSeeds: [7610],
		states: ["policy cutoff", "unsafe cutoff"],
		constructed: [
			{
				name: "funded queue window",
				enters: ["policy cutoff"],
				build: (h) => ({
					...h,
					receipt: new Date(instant).toISOString(),
					prior: [],
					declared: "",
					cap: 20,
				}),
			},
			{
				name: "unrepresentable queue end",
				enters: ["unsafe cutoff"],
				build: (h) => ({
					...h,
					receipt: new Date(instant).toISOString(),
					prior: [],
					declared: "",
					cap: Number.MAX_SAFE_INTEGER,
				}),
			},
		],
	},
	model(h) {
		let earliest = Infinity;
		const first = Date.parse(h.receipt);
		if (!Number.isFinite(first)) return "refused";
		if (h.cap !== null) {
			earliest = first + h.cap;
			if (!Number.isSafeInteger(earliest)) return "refused";
		}
		for (const stamp of [h.declared, ...h.prior]) {
			if (!stamp) continue;
			const t = Date.parse(stamp);
			if (!Number.isFinite(t)) return "refused";
			earliest = Math.min(earliest, t);
		}
		return earliest === Infinity ? "" : new Date(earliest).toISOString();
	},
	driver(h, observe) {
		const a = create(AccountSchema, {
			budgetPolicy: {
				schemaVersion: "hobo.budget-policy/v1",
				tenantId: "tenant",
				budgetId: "ci",
				periodId: "manual",
				revision: "r1",
				workloads: ["ci"],
				currency: "USD",
				limitMicros: 100,
				objective: "min-cost",
				enforcement: "conservative",
				periodKind: "manual",
				constraints:
					h.cap === null
						? []
						: [
								{
									key: "ci.queue.duration",
									unit: "ms",
									workload: "ci",
									maximum: h.cap,
								},
							],
			},
		});
		try {
			const pinned = pinCiQueueDeadline(
				create(JobSchema, { queueDeadlineAt: h.declared }),
				h.receipt,
				a,
				h.prior,
			);
			observe("cutoff", pinned.queueDeadlineAt);
		} catch (e) {
			observe(
				"cutoff",
				e instanceof Error &&
					/^invalid queue (receipt time|deadline)$|^unsafe queue deadline$/.test(
						e.message,
					)
					? "refused"
					: "unexpected error",
			);
		}
	},
	reached(h, _trace, expected) {
		if (h.cap === Number.MAX_SAFE_INTEGER && expected === "refused")
			return ["unsafe cutoff"];
		return h.cap !== null &&
			h.receipt !== "bad-receipt" &&
			expected === new Date(instant + h.cap).toISOString()
			? ["policy cutoff"]
			: [];
	},
	check(_h, trace, expected) {
		return differs("cutoff", deadlineLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "forgetting the policy time limit",
			law: deadlineLaw,
			history: { constructed: "funded queue window" },
			corrupt: (trace) => trace.map((t) => ({ ...t, value: "" })),
		},
	],
});
