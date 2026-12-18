import { readFileSync } from "node:fs";
import { create, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import {
	BudgetAdmissionDeniedError,
	BudgetReservationSchema,
} from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	AccountSchema,
	ConfigurationSchema,
	JobSchema,
	type Lease,
	OfferSchema,
} from "../src/_generated/ci_pb.js";
import { DesiredCiPolicySchema } from "../src/_generated/policy_pb.js";
import type { CiSharedBudgetHooks } from "../src/shared-budget.js";
import { LeaseStore } from "../src/store.js";

const policy = fromJsonString(
	DesiredCiPolicySchema,
	readFileSync(
		new URL(
			"../data-models/fixtures/valid/desired-policy.json",
			import.meta.url,
		),
		"utf8",
	),
);
const provider = policy.providers[0];
if (!provider) throw new Error("missing policy provider");
policy.providers = ["a", "b"].map((id) => ({
	...provider,
	id,
	connectionRef: id,
}));
if (!policy.budgetPolicy) throw new Error("missing shared budget");
policy.budgetPolicy.constraints = [
	{ key: "ci.attempts", workload: "ci", unit: "count", maximum: 2 },
	{ key: "ci.queue.duration", workload: "ci", unit: "ms", maximum: 2000 },
];

const now = "2026-10-26T12:00:00Z";
const queued = "2026-10-26T11:59:59Z";
const law = "authoritative CI candidate admission";
const replies = ["absent", "first", "second", "denied", "error"] as const;
const modes = ["conservative", "strict"] as const;
const histories = modes.flatMap((enforcement) =>
	replies.flatMap((reply) =>
		[false, true].map((reverse) => ({ reply, reverse, enforcement })),
	),
);

function charges(lease: Lease) {
	return {
		offer: lease.offerId,
		payer: lease.providerAccountId,
		usdMicros: lease.reservedPaidMicros,
		minutes: lease.reservedMinutes,
		deadline: lease.queueDeadlineAt,
		policy: [
			lease.budgetTenantId,
			lease.budgetId,
			lease.budgetPeriodId,
			lease.budgetPolicyRevision,
		],
	};
}

oracleProperty({
	id: "ci-authoritative-candidate-admission",

	work: { ratio: 1.01 },
	owns: [
		"src/store.ts#LeaseStore.reserve",
		"src/store.ts#LeaseStore.queueInside",
		"src/store.ts#LeaseStore.rebuild",
	],
	law: {
		statement:
			"Each demand holds the first locally eligible provider with parent funding. A definitive refusal tries the next candidate once, an indeterminate error stops, and missing authority cannot create a local hold.",
		authority:
			"docs/design/shared-budget-policy.md, Admission; packages/internal/ci/README.md, Apply routing and budgets",
		limits:
			"Two differently priced offers, one queued job and one fixed budget period. The hook supplies deterministic replies and records what CI asked it to fund.",
	},
	histories,
	label: ({ reply, reverse, enforcement }) =>
		`${enforcement}, ${reply}, ${reverse ? "reversed" : "ordered"} offers`,
	model({ reply }) {
		const selected = reply === "first" ? "a" : reply === "second" ? "b" : null;
		const asked =
			reply === "absent"
				? []
				: reply === "second" || reply === "denied"
					? ["a", "b"]
					: ["a"];
		const charge = (id: string) => ({
			offer: id,
			payer: id,
			usdMicros: id === "a" ? 2 : 4,
			minutes: 2,
			deadline: "2026-10-26T12:00:01.000Z",
			policy: ["acme", "ci", "manual-1", "r1"],
		});
		return {
			queuedDeadline: "2026-10-26T12:00:01.000Z",
			restoredPolicy: true,
			asked: asked.map((id) => ({
				...charge(id),
				metrics: [
					{ key: "ci.attempts", unit: "count", value: 2 },
					{ key: "ci.queue.duration", unit: "ms", value: 1000 },
					{ key: "work.concurrent", unit: "count", value: 1 },
					{ key: "work.duration", unit: "ms", value: 120000 },
				],
			})),
			selected: selected ? charge(selected) : null,
			held: selected ? [charge(selected)] : [],
			pendingBeforeReplay: selected ? [] : [7],
			pending: selected ? [] : [7],
			error: reply === "error" ? "authority unavailable" : "",
		};
	},
	driver({ reply, reverse, enforcement }, observe) {
		const asked: unknown[] = [];
		const unexpected = (): never => {
			throw new Error("unexpected authority operation");
		};
		const hooks: CiSharedBudgetHooks = {
			reserve(lease, measurements) {
				asked.push({
					...charges(lease),
					metrics:
						measurements &&
						[...measurements].sort((a, b) => a.key.localeCompare(b.key)),
				});
				if (asked.length > 2) throw new Error("candidate was retried");
				if (reply === "error") throw new Error("authority unavailable");
				if (reply === "denied" || (reply === "second" && lease.offerId === "a"))
					throw new BudgetAdmissionDeniedError(
						"provider.exhausted",
						"provider ceiling",
					);
				return create(BudgetReservationSchema, { status: "reserved" });
			},
			claim: unexpected,
			uncertain: unexpected,
			settle: unexpected,
			releaseUnused: unexpected,
		};
		const options: NonNullable<ConstructorParameters<typeof LeaseStore>[2]> = {
			providers: oracleProviders,
		};
		if (reply !== "absent") options.sharedBudget = hooks;
		const store = new LeaseStore(":memory:", undefined, options);
		try {
			const offers = ["a", "b"].map((id) =>
				create(OfferSchema, {
					id,
					provider: "github",
					providerAccountId: id,
					backend: "gh-actions",
					enabled: true,
					bridgeAcknowledged: true,
					runsOn: "ubuntu-24.04",
					observedAt: queued,
					validUntil: "2026-10-27T12:00:00Z",
					sourceUrl: "https://example.test/usage",
					priceMicrosPerMinute: id === "a" ? 1 : 2,
					budgetMicros: 10,
					concurrency: 1,
				}),
			);
			const account = create(AccountSchema, {
				id: "acme",
				budgetMicros: 10,
				maxRuntimeMinutes: 1,
				startupMinutes: 1,
				offers: reverse ? offers.reverse() : offers,
			});
			const job = create(JobSchema, {
				id: 7,
				runId: 5,
				runAttempt: 2,
				repositoryId: 10,
				installationId: 1,
				repository: "example/repository",
				action: "queued",
			});
			const body = toJsonString(DesiredCiPolicySchema, {
				...policy,
				budgetPolicy: { ...policy.budgetPolicy, enforcement },
			});

			const older = "2026-10-26T11:59:00Z";
			for (const neighbor of [
				{ ...job, id: job.id + 1 },
				{ ...job, repositoryId: job.repositoryId + 1 },
				{ ...job, runAttempt: job.runAttempt - 1 },
			]) {
				store.queue(neighbor, older);
				store.observe({ ...neighbor, action: "completed" }, older);
			}
			const config = fromJsonString(
				ConfigurationSchema,
				readFileSync(
					new URL(
						"../data-models/fixtures/valid/configuration.json",
						import.meta.url,
					),
					"utf8",
				),
			);
			config.accounts = [account];
			const connection = config.connections[0];
			if (!connection) throw new Error("missing repository binding");
			connection.accountId = account.id;
			connection.repositoryId = job.repositoryId;
			connection.repository = job.repository;
			connection.installationId = job.installationId;
			store.configure(config, 0, queued);
			store.putControlRecord("ci-policy:acme", "acme", body, queued);
			const unbound = { ...job, repositoryId: 99 };
			store.queue(unbound, queued);
			store.withdrawQueuedJob(unbound, queued);
			store.queue(job, queued);
			const queuedDeadline = store.pendingJobs()[0]?.queueDeadlineAt;
			let error = "";
			let selected: Lease | undefined;
			try {
				selected = store.reserve(account, job, now);
			} catch (cause) {
				error = cause instanceof Error ? cause.message : String(cause);
			}
			const pendingBeforeReplay = store.pendingJobs().map((j) => j.id);
			store.rebuild();
			observe("reservation", {
				queuedDeadline,
				restoredPolicy:
					store.controlRecord("ci-policy:acme")?.bodyJson === body,
				asked,
				selected: selected ? charges(selected) : null,
				pendingBeforeReplay,
				held: store.all().map(charges),
				pending: store.pendingJobs().map((j) => j.id),
				error,
			});
		} catch (cause) {
			observe(
				"reservation",
				cause instanceof Error ? cause.message : String(cause),
			);
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return differs("reservation", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "skipping the next funded candidate",
			law,
			history: { enumerated: 4 },
			corrupt: (trace) =>
				trace.map((t) => ({ ...t, value: { ...Object(t.value), held: [] } })),
		},
	],
});
