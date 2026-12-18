import { DatabaseSync } from "node:sqlite";
import { clone, create, toJsonString } from "@bufbuild/protobuf";
import { ProviderAccountExposureSchema } from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import configuration from "../data-models/fixtures/valid/configuration.json" with {
	type: "json",
};
import desired from "../data-models/fixtures/valid/desired-policy.json" with {
	type: "json",
};
import {
	AccountSchema,
	CiEventSchema,
	ConfigurationSchema,
	ConfigurationStateSchema,
	JobSchema,
	OfferSchema,
} from "../src/_generated/ci_pb.js";
import { parsePipeline } from "../src/execution.js";
import { createCiSharedBudgetHooks } from "../src/shared-budget.js";
import { LeaseStore } from "../src/store.js";
import {
	createBudgetStoreFixture,
	NOW,
	quoteLease,
} from "./fixtures/shared-budget-store.js";

type Snapshot = {
	account?: string;
	tenant?: string;
	budget?: string;
	period?: string;
	revision?: string;
	limit?: number;
	spent?: number;
	observed?: number | null;
	unscoped?: boolean;
	native?: string;
	provider?: "github" | "blacksmith";
	offer?: string;
	nativeSpend?: number;
	nativeObserved?: number;
	utcOffset?: boolean;
	freeMinutes?: number;
	validUntilOffset?: boolean;
};

function instant(tick: number) {
	return new Date(Date.UTC(2026, 10, 1, 12, 0, tick)).toISOString();
}

function account(values: Snapshot) {
	const base = configuration.accounts[0];
	const original = base?.offers[0];
	if (!base || !original) throw new Error("missing configuration fixture");
	const observedAt = (tick: number) =>
		values.utcOffset ? instant(tick).replace("Z", "+00:00") : instant(tick);
	const result = create(AccountSchema, {
		...base,
		id: values.account ?? "account",
		budgetMicros: 100,
		spentMicros: values.spent ?? 10,
		usageObservedAt:
			values.observed === null ? "" : observedAt(values.observed ?? 1),
		offers: [
			create(OfferSchema, {
				...original,
				enabled: true,
				bridgeAcknowledged: true,
				id: values.offer ?? "offer",
				provider: values.provider ?? "github",
				providerAccountId: values.native ?? values.account ?? "account",
				budgetMicros: 100,
				spentMicros: values.nativeSpend ?? 5,
				observedAt: observedAt(values.nativeObserved ?? 1),
				freeMinutes: values.freeMinutes ?? 0,
				validUntil: values.validUntilOffset
					? instant(3600).replace("Z", "+00:00")
					: instant(3600),
			}),
		],
	});
	if (!values.unscoped)
		result.budgetPolicy = {
			...desired.budgetPolicy,
			tenantId: values.tenant ?? "tenant",
			budgetId: values.budget ?? "budget",
			periodId: values.period ?? "p1",
			revision: values.revision ?? "r1",
			limitMicros: values.limit ?? 100,
		};
	return result;
}

const allow = (...snapshots: Snapshot[]) => ({ snapshots, committed: true });
const refuse = (...snapshots: Snapshot[]) => ({ snapshots, committed: false });
const initial = allow({});
const removed = allow();
const successor = {
	period: "p2",
	revision: "r2",
	spent: 0,
	observed: 2,
	nativeSpend: 0,
	nativeObserved: 2,
};
const other = { account: "other" };
const restored = { observed: 2, nativeObserved: 2 };

const cases = {
	"unchanged revision and equality": [initial, allow({})],
	"equivalent instants agree on unchanged facts": [
		initial,
		allow({ utcOffset: true }),
	],
	"offset spelling cannot change account usage": [
		initial,
		refuse({ spent: 11, utcOffset: true }),
	],
	"offset spelling cannot manufacture a native credit": [
		initial,
		refuse({ freeMinutes: 10, utcOffset: true }),
	],
	"new revision may change a cap": [
		initial,
		allow({ revision: "r2", limit: 50 }),
	],
	"equivalent expiry preserves the rate and usage facts": [
		initial,
		allow({ validUntilOffset: true }),
	],
	"fresh period may lower spend": [
		initial,
		allow(successor),
		allow({ ...successor, spent: 1, observed: 3 }),
	],
	"retired revision in same period": [
		initial,
		allow({ revision: "r2" }),
		removed,
		refuse(restored),
	],
	"retired period under a new revision": [
		initial,
		allow(successor),
		removed,
		refuse({ observed: 3, nativeObserved: 3, revision: "r3" }),
	],
	"bound revision cannot change contents": [
		initial,
		removed,
		refuse({ ...restored, limit: 200 }),
		allow(restored),
	],
	"same-period spend cannot fall under a new revision": [
		initial,
		removed,
		refuse({ ...restored, revision: "r2", spent: 9 }),
	],
	"valid same-period increase": [
		initial,
		allow({ ...restored, spent: 11, nativeSpend: 6 }),
	],
	"account alias keeps global budget spending": [
		initial,
		removed,
		refuse({ ...other, ...restored, spent: 0 }),
	],
	"account alias keeps global budget observation": [
		initial,
		removed,
		refuse({ ...other, observed: 0 }),
	],
	"removed account cannot omit observation": [
		initial,
		removed,
		refuse({ ...restored, observed: null }),
	],
	"removed account cannot lose its authority": [
		initial,
		removed,
		refuse({ ...restored, unscoped: true }),
	],
	"removed account cannot rebind budget": [
		initial,
		removed,
		refuse({ ...restored, budget: "other" }),
	],
	"removed account cannot rebind tenant": [
		initial,
		removed,
		refuse({ ...restored, tenant: "other" }),
	],
	"unrelated tenant can reuse a revision": [
		initial,
		allow({ ...other, tenant: "second", limit: 200, spent: 0 }),
	],
	"unrelated budget can reuse a revision": [
		initial,
		allow({ ...other, budget: "second", limit: 200, spent: 0 }),
	],
	"unscoped account keeps its own spend": [
		allow({ unscoped: true }),
		removed,
		refuse({ ...restored, unscoped: true, spent: 0 }),
	],
	"moving to a shared authority with settled local history": [
		allow({ unscoped: true }),
		allow({ ...restored, spent: 0, nativeSpend: 0 }),
	],
	"independent unscoped accounts": [
		allow({ unscoped: true }),
		allow({ ...other, unscoped: true, spent: 0 }),
	],
	"native payer retains spend across offer aliases": [
		initial,
		removed,
		refuse({ ...restored, offer: "alias", nativeSpend: 0 }),
	],
	"native payer requires fresh evidence after removal": [
		initial,
		removed,
		refuse({}),
	],
	"provider account revival with a continuously present offer name": [
		initial,
		allow({ native: "other" }),
		refuse({}),
		allow(restored),
	],
	"provider kind revival with a continuously present offer name": [
		initial,
		allow({ provider: "blacksmith" }),
		refuse({}),
		allow(restored),
	],
	"renamed account may retain exact spend at newer native observation": [
		allow({ unscoped: true }),
		removed,
		allow({ unscoped: true, account: "other", native: "account", ...restored }),
	],
	"native payer accepts fresh evidence after removal": [
		initial,
		removed,
		allow(restored),
	],
	"renamed offer requires newer observation": [
		initial,
		refuse({ offer: "alias" }),
		allow({ ...restored, offer: "alias" }),
	],
	"native observation cannot regress": [
		initial,
		removed,
		refuse({ ...restored, nativeObserved: 0 }),
	],
	"continuously configured native observation cannot regress": [
		initial,
		refuse({ observed: 2, nativeObserved: 0 }),
	],
	"unscoped native payer cannot replenish by changing owners": [
		allow({ unscoped: true }),
		removed,
		refuse({
			...other,
			...restored,
			unscoped: true,
			native: "account",
			spent: 9,
		}),
	],
	"two accounts sharing one policy": [allow({}, other), allow({}, other)],
	"one proposal cannot bind two contents": [
		refuse({}, { ...other, limit: 101 }),
		initial,
	],
	"one proposal cannot activate two revisions": [
		refuse({}, { ...other, revision: "r2" }),
		initial,
	],
	"one proposal cannot activate two periods": [
		refuse({ ...other, period: "p2", revision: "r2" }, {}),
		initial,
	],
	"two independent authorities in one proposal": [
		allow({}, { ...other, tenant: "second", limit: 200 }),
	],
	"permitted revival still needs a new observation for changed spend": [
		initial,
		removed,
		refuse({ spent: 11, nativeObserved: 2 }),
		allow({ ...restored, spent: 11 }),
	],
};

const histories = Object.entries(cases).map(([name, steps]) => ({
	name,
	steps,
}));
const law = "durable budget configuration history";

oracleProperty({
	id: "ci-configuration-budget-history",
	owns: [
		"src/store.ts#historicalBudgetIdentity",
		"src/store.ts#LeaseStore.validateFinancialHistory",
	],
	law: {
		statement:
			"Each funding authority has one current policy and period. Its revision binds immutable content, retired identities stay retired, and same-period spending and observations survive account removal and renaming. Refused writes cannot advance the journal.",
		authority:
			"docs/design/shared-budget-policy.md, Admission and execution, Signals, observations and replay; packages/internal/ci/README.md, allocation snapshots",
		limits:
			"Changes durable CI configurations without outstanding leases. Settlement and release test the receipts required for an open liability.",
	},
	histories,
	model(h) {
		let revision = 0;
		let current: Snapshot[] = [];
		return h.steps.map(({ committed, snapshots }) => {
			if (committed) {
				revision++;
				current = snapshots;
			}
			return {
				result: committed ? "committed" : "refused",
				revision,
				events: revision,
				balances: current.map((snapshot) => ({
					account: snapshot.account ?? "account",
					spend: snapshot.spent ?? 10,
					providerSpend: snapshot.nativeSpend ?? 5,
					freeMinutes: snapshot.freeMinutes ?? 0,
				})),
				replayed: true,
			};
		});
	},
	driver(h, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			for (const step of h.steps) {
				const config = create(ConfigurationSchema, {
					accounts: step.snapshots.map(account),
				});
				const revision = store.configuration()?.revision ?? 0;
				let result = "committed";
				try {
					store.configure(config, revision, instant(10));
				} catch (error) {
					result =
						error instanceof Error && error.constructor === Error
							? "refused"
							: "unexpected failure";
				}
				const current = store.configuration();
				const before =
					current && toJsonString(ConfigurationStateSchema, current);
				store.rebuild();
				const after = store.configuration();
				observe("configuration", {
					result,
					revision: after?.revision ?? 0,
					events: store.journalHead(),
					balances: (after?.configuration?.accounts ?? []).map((saved) => ({
						account: saved.id,
						spend: saved.spentMicros,
						providerSpend: saved.offers[0]?.spentMicros,
						freeMinutes: saved.offers[0]?.freeMinutes,
					})),
					replayed:
						(after && toJsonString(ConfigurationStateSchema, after)) === before,
				});
			}
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return (
			differs(
				"configuration",
				law,
				trace.map((entry) => entry.value),
				expected,
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "reopened a retired period",
			law,
			history: {
				enumerated: histories.findIndex(
					(h) => h.name === "retired period under a new revision",
				),
			},
			corrupt: (trace) =>
				trace.map((entry, i) =>
					i === trace.length - 1 ? { ...entry, value: "reopened" } : entry,
				),
		},
	],
});

const ledgerLaw = "period cutover preserves remaining liabilities";
const statuses = [
	"held",
	"unverified cancellation",
	"verified cancellation",
	"estimated usage",
	"completed without a final invoice",
	"final usage",
] as const;
const partitions = ["current", "another tenant", "another budget"] as const;
const rollovers = statuses.flatMap((status) =>
	partitions.map((partition) => ({ status, partition })),
);
oracleProperty({
	id: "configuration-period-liabilities",
	owns: ["src/store.ts#LeaseStore.validateFinancialHistory"],
	law: {
		statement:
			"A manual period can retire after all of its native executions have final usage or a verified cancellation. A reservation in a different tenant or budget cannot hold this period open.",
		authority:
			"docs/design/shared-budget-policy.md, Admission and execution, step 7, and Signals, observations and replay",
		limits:
			"The parent is a real SQLite budget authority. Final-usage and unused-work evidence is supplied by trusted fixture adapters for a single funded pipeline.",
	},
	histories: rollovers,
	model({ status, partition }) {
		const retired =
			partition !== "current" ||
			status === "verified cancellation" ||
			status === "final usage";
		return {
			retired,
			period: retired ? "p2" : "p1",
			revision: retired ? 2 : 1,
		};
	},
	driver({ status, partition }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const h = createBudgetStoreFixture(cleanup);
			const target =
				partition === "current" ? h.account : clone(AccountSchema, h.account);
			if (!target.budgetPolicy) throw new Error("missing shared policy");
			if (partition !== "current") {
				target.id = "other";
				target.offers = [];
				if (partition === "another tenant")
					target.budgetPolicy.tenantId = "other";
				else target.budgetPolicy.budgetId = "other";
				h.config.accounts.push(target);
			}
			const hooks = createCiSharedBudgetHooks({
				authority: h.parent,
				quoteLease,
				now: () => NOW,
				verifyUnused: (lease, proof) => proof === `unused:${lease.id}`,
				verifyFinalUsage: (lease, proof) =>
					proof.usageEvidenceRef === `invoice:${lease.id}` &&
					proof.sourceStoppedEvidenceRef === `stopped:${lease.id}`,
			});
			const store = new LeaseStore(":memory:", undefined, {
				providers: oracleProviders,
				sharedBudget: hooks,
			});
			cleanup.push(() => store.close());
			store.configure(h.config, 0, NOW);
			const lease = store.reservePipeline(
				h.account,
				h.pipeline,
				["native"],
				NOW,
			);
			if (!lease) throw new Error("missing funded execution");
			if (
				status === "unverified cancellation" ||
				status === "verified cancellation"
			) {
				store.transition(
					lease.id,
					["reserved"],
					(entry) => {
						entry.state = "cancelled";
					},
					"ci.LeaseCancelled",
					NOW,
				);
				if (status === "verified cancellation")
					store.releaseUnusedSharedBudget(lease.id, `unused:${lease.id}`, NOW);
			}
			if (status === "completed without a final invoice") {
				store.transition(
					lease.id,
					["reserved"],
					(entry) => {
						entry.state = "completed";
					},
					"ci.RunCompleted",
					NOW,
				);
			}
			if (status === "estimated usage" || status === "final usage") {
				store.transition(
					lease.id,
					["reserved"],
					(entry) => {
						entry.state = "running";
					},
					"ci.PipelineStarted",
					NOW,
				);
				store.settle(
					lease.id,
					0,
					0,
					NOW,
					undefined,
					NOW,
					undefined,
					status === "final usage"
						? {
								usageEvidenceRef: `invoice:${lease.id}`,
								sourceStoppedEvidenceRef: `stopped:${lease.id}`,
								providerAccounts: [
									create(ProviderAccountExposureSchema, {
										providerAccountId: "github:owned",
										liabilityMicros: 0,
									}),
								],
							}
						: undefined,
				);
			}
			store.rebuild();
			target.budgetPolicy.periodId = "p2";
			target.budgetPolicy.revision = "r2";
			let retired = true;
			try {
				store.configure(h.config, 1, NOW);
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!error.message.includes("liabilities remain active")
				)
					throw error;
				retired = false;
			}
			store.rebuild();
			const state = store.configuration();
			observe("cutover", {
				retired,
				revision: state?.revision,
				period: state?.configuration?.accounts.find(
					(entry) => entry.id === target.id,
				)?.budgetPolicy?.periodId,
			});
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check(_h, trace, expected) {
		return differs("cutover", ledgerLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "forgave an estimated native charge",
			law: ledgerLaw,
			history: {
				enumerated: rollovers.findIndex(
					(h) => h.status === "estimated usage" && h.partition === "current",
				),
			},
			corrupt: (trace) =>
				trace.map((point) => ({
					...point,
					value: { retired: true, period: "p2", revision: 2 },
				})),
		},
	],
});

const nativeLaw = "native usage survives an offer rename";
const nativeHistories = [
	{ paid: false, tick: 9, valid: false },
	{ paid: false, tick: 10, valid: true },
	{ paid: true, tick: 19, valid: false },
	{ paid: true, tick: 20, valid: true },
	{ paid: true, tick: 21, valid: true },
];
oracleProperty({
	id: "configuration-native-evidence",
	owns: ["src/store.ts#LeaseStore.validateFinancialHistory"],
	law: {
		statement:
			"Renaming a provider offer requires an observation newer than the previous snapshot and at least as recent as native work for the same payer. Delayed reconciliation cannot move the provider's actual usage time.",
		authority:
			"docs/design/shared-budget-policy.md, Signals, observations and replay; packages/internal/ci/README.md, allocation snapshots",
		limits:
			"A single local paid pipeline is cancelled unused or settled after completion. A different provider or provider account is an independent financial bucket.",
	},
	histories: [
		...nativeHistories.flatMap((h) =>
			(["same", "another provider", "another payer"] as const).map((payer) => ({
				...h,
				payer,
				previousAlias: false,
			})),
		),
		{
			paid: true,
			tick: 1,
			valid: true,
			payer: "same" as const,
			previousAlias: true,
		},
	],
	model(h) {
		return h.payer !== "same" || h.valid;
	},
	driver(h, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const target = account({ unscoped: true });
			const worker =
				h.payer === "same"
					? target
					: account({
							account: "worker",
							native: h.payer === "another provider" ? "account" : "other",
							unscoped: true,
						});
			const offer = worker.offers[0];
			if (!offer) throw new Error("missing funded fixture offer");
			worker.maxRuntimeMinutes = 1;
			worker.startupMinutes = 1;
			offer.priceMicrosPerMinute = 1;
			if (h.payer === "another provider") offer.provider = "blacksmith";
			const config = create(ConfigurationSchema, {
				accounts: h.payer === "same" ? [target] : [target, worker],
			});
			if (h.previousAlias) {
				const earlier = clone(ConfigurationSchema, config);
				const old = earlier.accounts[0]?.offers[0];
				if (!old) throw new Error("missing original alias");
				old.id = "earlier";
				old.observedAt = instant(0);
				store.configure(earlier, 0, instant(1));
			}
			store.configure(config, Number(h.previousAlias), instant(2));
			const pipeline = parsePipeline(
				JSON.stringify({
					id: "build",
					accountId: worker.id,
					timeoutSeconds: 30,
					steps: [{ id: "step", argv: ["true"] }],
				}),
			);
			const lease = store.reservePipeline(
				worker,
				pipeline,
				["offer"],
				instant(10),
			);
			if (!lease)
				throw new Error("fixture unable to reserve a native execution");
			if (h.paid)
				store.settle(lease.id, 0, 1, instant(30), undefined, instant(20));
			else
				store.transition(
					lease.id,
					["reserved"],
					(entry) => {
						entry.state = "cancelled";
					},
					"ci.LeaseCancelled",
					instant(15),
				);
			store.rebuild();
			const next = clone(ConfigurationSchema, config);
			const renamed = next.accounts[0]?.offers[0];
			if (!renamed) throw new Error("target offer missing");
			if (!h.previousAlias) renamed.id = "renamed";
			renamed.observedAt = instant(h.tick);
			let valid = true;
			try {
				store.configure(next, 1 + Number(h.previousAlias), instant(40));
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!error.message.includes("observation covering history")
				)
					throw error;
				valid = false;
			}
			observe("accepted observation", valid);
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return (
			differs("accepted observation", nativeLaw, trace[0]?.value, expected) ??
			pass
		);
	},
	calibrations: [
		{
			name: "forgot completed usage",
			law: nativeLaw,
			history: { enumerated: 6 },
			corrupt: (trace) => trace.map((event) => ({ ...event, value: true })),
		},
	],
});

oracleProperty({
	id: "configure-initial-shared-authorization",
	owns: ["src/store.ts#LeaseStore.validateFinancialHistory"],
	law: {
		statement:
			"An account may adopt shared funding after its outstanding local work completes. Unrelated local obligations keep their original payer and allow another account to adopt shared funding.",
		authority:
			"docs/design/shared-budget-policy.md, Admission and execution and Signals, observations and replay",
		limits:
			"Two local accounts have different native payers. One reserves a pipeline before the proposed funding change.",
	},
	histories: [
		"active on this account",
		"completed on this account",
		"active on another account",
	],
	model: (h) => h !== "active on this account",
	driver(h, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const target = account({ unscoped: true });
			const worker =
				h === "active on another account"
					? account({ account: "other", unscoped: true })
					: target;
			const offer = worker.offers[0];
			if (!offer) throw new Error("missing local offer");
			offer.priceMicrosPerMinute = 1;
			const config = create(ConfigurationSchema, {
				accounts: target === worker ? [target] : [target, worker],
			});
			store.configure(config, 0, instant(2));
			const pipeline = parsePipeline(
				JSON.stringify({
					id: "build",
					accountId: worker.id,
					timeoutSeconds: 30,
					steps: [{ id: "step", argv: ["true"] }],
				}),
			);
			const lease = store.reservePipeline(
				worker,
				pipeline,
				["offer"],
				instant(3),
			);
			if (!lease) throw new Error("failed to fund local pipeline");
			if (h === "completed on this account")
				store.settle(lease.id, 0, 1, instant(4));
			target.budgetPolicy = desired.budgetPolicy;
			let allowed = true;
			try {
				store.configure(config, 1, instant(5));
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!error.message.includes("liabilities remain active")
				)
					throw error;
				allowed = false;
			}
			observe("funding change", allowed);
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return (
			differs("funding change", ledgerLaw, trace[0]?.value, expected) ?? pass
		);
	},
	calibrations: [
		{
			name: "dropped the local hold",
			law: ledgerLaw,
			history: { enumerated: 0 },
			corrupt: (trace) => trace.map((entry) => ({ ...entry, value: true })),
		},
	],
});

oracleProperty({
	id: "configuration-journal-integrity",
	owns: [
		"src/store.ts#readConfigurationState",
		"src/store.ts#LeaseStore.configuration",
		"src/store.ts#LeaseStore.jobOwner",
		"src/store.ts#LeaseStore.validateFinancialHistory",
	],
	law: {
		statement:
			"A configuration event without the configuration it certifies cannot replace the last known funding authority, whether rebuilding its projection or proposing a new revision.",
		authority:
			"docs/design/shared-budget-policy.md, Signals, observations and replay",
		limits:
			"A real SQLite journal starts from one committed policy. The next event is a valid configuration record or a record with the configuration missing.",
	},
	histories: ["complete configuration", "missing configuration"],
	model: (h) =>
		h === "complete configuration"
			? {
					replay: true,
					updated: true,
					revision: 3,
					readable: true,
					jobRecorded: true,
				}
			: {
					replay: false,
					updated: false,
					revision: 1,
					readable: false,
					jobRecorded: false,
				},
	driver(h, observe) {
		const db = new DatabaseSync(":memory:");
		const store = new LeaseStore(":memory:", db, {
			providers: oracleProviders,
		});
		try {
			const config = create(ConfigurationSchema, { accounts: [account({})] });
			store.configure(config, 0, instant(2));
			const state = create(ConfigurationStateSchema, {
				revision: 2,
				updatedAt: instant(3),
			});
			if (h === "complete configuration") state.configuration = config;
			db.prepare("INSERT INTO events(body) VALUES (?)").run(
				toJsonString(
					CiEventSchema,
					create(CiEventSchema, {
						type: "ci.ConfigurationChanged",
						at: instant(3),
						detail: toJsonString(ConfigurationStateSchema, state),
					}),
				),
			);
			const attempt = (operation: () => void) => {
				try {
					operation();
					return true;
				} catch (error) {
					if (
						!(error instanceof Error) ||
						error.message !== "missing configuration in CI financial history"
					)
						return "unexpected configuration failure";
					return false;
				}
			};
			const replay = attempt(() => store.rebuild());
			const updated = attempt(() => {
				store.configure(
					config,
					store.configuration()?.revision ?? 0,
					instant(4),
				);
			});
			const revision = store.configuration()?.revision;
			db.prepare("UPDATE configuration_state SET body=? WHERE id=1").run(
				toJsonString(ConfigurationStateSchema, state),
			);
			const readable = attempt(() => {
				store.configuration();
			});
			const head = store.journalHead();
			attempt(() => {
				store.observe(
					create(JobSchema, { id: 4, action: "completed" }),
					instant(5),
				);
			});
			observe("funding projection", {
				replay,
				updated,
				revision,
				readable,
				jobRecorded: store.journalHead() > head,
			});
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return (
			differs("funding projection", law, trace[0]?.value, expected) ?? pass
		);
	},
	calibrations: [
		{
			name: "replayed an empty funding event",
			law,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((entry) => ({ ...entry, value: { replay: true } })),
		},
	],
});

const times: {
	at: string;
	error: string | null;
	empty?: boolean;
	observed?: number | null;
	native?: number;
}[] = [
	{ at: "", error: "invalid configuration timestamp" },
	{ at: "unknown", error: "invalid configuration timestamp" },
	{ at: "", empty: true, error: "invalid configuration timestamp" },
	{ at: "2026-10-27", empty: true, error: "invalid configuration timestamp" },
	{ at: instant(0), empty: true, error: null },
	{
		at: instant(0),
		error: "future account usage snapshot",
		observed: 1,
		native: 0,
	},
	{
		at: instant(0),
		error: "future provider usage snapshot",
		observed: 0,
		native: 1,
	},
	{
		at: instant(0),
		error: "future provider usage snapshot",
		observed: null,
		native: 1,
	},
	{ at: instant(1), error: null },
	{ at: instant(2), error: null },
];
oracleProperty({
	id: "ci-configuration-clock",
	owns: ["src/store.ts#LeaseStore.configure"],
	law: {
		statement:
			"A funding configuration requires a valid publication instant at or after the usage it asserts. A rejected publication preserves the prior journal and spending snapshot.",
		authority:
			"packages/ci-gh-actions/README.md, allocation snapshots and observation publication",
		limits:
			"Exercises first and subsequent durable configuration writes, including snapshots with account and native usage evidence.",
	},
	histories: times.flatMap((time) =>
		[true, false].map((initial) => ({ ...time, initial })),
	),
	model({ at, error, initial }) {
		const valid = error === null;
		return {
			error,
			updatedAt: valid ? at : initial ? null : instant(1),
			revision: Number(!initial) + Number(valid),
			events: Number(!initial) + Number(valid),
		};
	},
	driver({ at, initial, empty, observed, native }, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const config = create(ConfigurationSchema, {
				accounts: empty
					? []
					: [
							account({
								observed: observed === undefined ? 1 : observed,
								nativeObserved: native ?? 1,
							}),
						],
			});
			if (!initial) store.configure(config, 0, instant(1));
			let error: string | null = null;
			try {
				store.configure(config, Number(!initial), at);
			} catch (cause) {
				error =
					cause instanceof Error
						? cause.message
						: "unknown publication failure";
			}
			observe("publication", {
				error,
				updatedAt: store.configuration()?.updatedAt ?? null,
				revision: store.configuration()?.revision ?? 0,
				events: store.journalHead(),
			});
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return differs("publication", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "published without a clock",
			law,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: {
						...Object(entry.value),
						error: null,
						revision: 1,
						events: 1,
					},
				})),
		},
	],
});
