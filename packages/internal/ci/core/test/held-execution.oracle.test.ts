import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
	clone,
	create,
	fromJsonString,
	toJsonString,
} from "@bufbuild/protobuf";
import {
	HostingQuoteSchema,
	ProviderAccountExposureSchema,
} from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	CiEventSchema,
	ConfigurationSchema,
	JobSchema,
	LeaseSchema,
	SandboxPricingSchema,
} from "../src/_generated/ci_pb.js";
import { DesiredCiPolicySchema } from "../src/_generated/policy_pb.js";
import {
	ciReservationId,
	createCiSharedBudgetHooks,
} from "../src/shared-budget.js";
import { SqliteCiStore } from "../src/sqlite-store.js";
import { LeaseStore } from "../src/store.js";
import {
	createBudgetStoreFixture,
	NOW,
	quoteLease,
	UNTIL,
} from "./fixtures/shared-budget-store.js";

const bridge = fromJsonString(
	ConfigurationSchema,
	readFileSync(
		new URL(
			"../data-models/fixtures/valid/configuration.json",
			import.meta.url,
		),
		"utf8",
	),
).connections[0];
if (!bridge) throw new Error("missing workflow bridge");
const connection = { ...bridge, accountId: "ci" };
const phases = ["dispatching", "claiming", "running"] as const;
const situations = [
	"exact ceiling",
	"equivalent expiry",
	"changed expiry",
	"one nanosecond earlier",
	"one nanosecond later",
	"reduced rate",
	"disabled offer",
	"insufficient startup",
	"withdrawn credit",
	"account overrun",
	"at queue deadline",
	"before queue deadline",
	"parent overrun",
	"parent fully funded",
	"expired parent quote",
	"entire timeout allocated to startup",
	"trusted parent bound",
	"caller-funded local hold",
	"replacement payer after revocation",
	"zero price with withdrawn credit",
] as const;
const histories = situations.flatMap((situation, index) =>
	(["local", "parent"] as const)
		.filter((mode) =>
			mode === "parent"
				? situation !== "withdrawn credit" &&
					situation !== "zero price with withdrawn credit" &&
					situation !== "caller-funded local hold"
				: ![
						"parent overrun",
						"parent fully funded",
						"expired parent quote",
						"trusted parent bound",
					].includes(situation),
		)
		.map((mode) => ({
			situation,
			mode,
			phase: phases[index % phases.length] ?? "dispatching",
		})),
);
const law = "only a currently funded hold permits an execution effect";
const instant = (offset: number) =>
	new Date(Date.parse(NOW) + offset).toISOString();

function settleOtherWork(
	parent: ReturnType<typeof createBudgetStoreFixture>["parent"],
	actual: number,
) {
	const snapshot = parent.read(NOW);
	if (!snapshot.identity) throw new Error("missing budget identity");
	const payer = "github:owned";
	const command = {
		reservationId: "hosting:other",
		requestDigest: "hosting:request",
		identity: snapshot.identity,
		expectedSeq: snapshot.seq,
		now: NOW,
		quote: create(HostingQuoteSchema, {
			quoteId: "hosting:quote",
			yardId: "yard",
			providerId: "github",
			ownerTenantId: "tenant",
			currency: "USD",
			totalMicros: 1,
			liabilityBoundMicros: 1,
			requestDigest: "hosting:request",
			observedAt: NOW,
			validUntil: UNTIL,
			components: [{ name: "hosting", costMicros: 1 }],
			providerAccounts: [{ providerAccountId: payer, liabilityMicros: 1 }],
		}),
	};
	parent.reserve(command);
	parent.settle(command.reservationId, actual, {
		usageEvidenceRef: "hosting:invoice",
		sourceStoppedEvidenceRef: "hosting:stopped",
		providerAccounts: [
			create(ProviderAccountExposureSchema, {
				providerAccountId: payer,
				liabilityMicros: actual,
			}),
		],
	});
}

oracleProperty({
	id: "ci-held-execution-funding",
	owns: [
		"src/store.ts#LeaseStore.transition",
		"src/store.ts#LeaseStore.authorizeHeldEffect",
	],
	law: {
		statement:
			"An execution effect claims one current reservation for its original payer, rate, validity instant and funded runtime. A refused effect preserves the previous state, the original hold and any earlier claim.",
		authority:
			"docs/design/shared-budget-policy.md, transaction and execution boundaries; packages/internal/ci/README.md, routing and budgets",
		limits:
			"A two-minute GitHub workflow reservation, the local SQLite store, a durable SQLite parent and a separately settled hosting operation. Each case changes one funding fact before a host transition.",
	},
	histories,
	label: ({ situation, mode, phase }) => `${mode} ${phase}: ${situation}`,
	model({ situation, mode, phase }) {
		const allowed = [
			"exact ceiling",
			"equivalent expiry",
			"before queue deadline",
			"parent fully funded",
			"entire timeout allocated to startup",
			"trusted parent bound",
			"caller-funded local hold",
		].includes(situation);
		const previous =
			phase === "dispatching"
				? "reserved"
				: phase === "claiming"
					? "dispatched"
					: "claiming";
		const held =
			situation === "withdrawn credit"
				? 100
				: situation === "zero price with withdrawn credit"
					? 0
					: 200;
		return {
			allowed,
			dispatchTime:
				phase === "dispatching"
					? allowed
						? situation === "before queue deadline"
							? instant(59999)
							: instant(10)
						: ""
					: NOW,
			state: allowed ? phase : previous,
			events: Number(allowed),
			held,
			parentHeld: mode === "parent" ? held : 0,
			parentStatus: mode === "parent" ? "held" : "",
			claimed: mode === "parent" && (allowed || phase !== "dispatching"),
			settled:
				situation === "parent overrun"
					? 101
					: situation === "parent fully funded"
						? 100
						: 0,
		};
	},
	driver({ situation, mode, phase }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { account, config, parent } = createBudgetStoreFixture(
				cleanup,
				situation === "trusted parent bound" ? "strict" : "conservative",
			);
			config.connections = [connection];
			const offer = account.offers[0];
			if (!offer) throw new Error("missing initial offer");
			account.budgetMicros = 200;
			offer.concurrency = 1;
			if (mode === "local") account.budgetPolicy = undefined;
			if (situation === "withdrawn credit") offer.freeMinutes = 1;
			if (situation === "zero price with withdrawn credit") {
				offer.freeMinutes = 1;
				offer.priceMicrosPerMinute = 0;
			}
			let clock = NOW;
			const sharedBudget = createCiSharedBudgetHooks({
				authority: parent,
				verifyProviderLiabilityBound: (row, quote) =>
					row.providerAccountId === "owned" &&
					quote.liabilityBoundMicros === 200,
				now: () => clock,
				quoteLease: (row) => {
					const quote = quoteLease(row);
					if (situation === "expired parent quote")
						quote.validUntil = instant(10);
					return quote;
				},
			});
			const options: NonNullable<ConstructorParameters<typeof LeaseStore>[2]> =
				{ providers: oracleProviders };
			if (mode === "parent") options.sharedBudget = sharedBudget;
			const store = new LeaseStore(":memory:", undefined, options);
			cleanup.push(() => store.close());
			if (situation !== "caller-funded local hold")
				store.configure(config, 0, NOW);
			const job = create(JobSchema, {
				id: 7,
				runId: 4,
				runAttempt: 1,
				repository: connection.repository,
				installationId: connection.installationId,
				repositoryId: connection.repositoryId,
				action: "queued",
				queueDeadlineAt: instant(60000),
			});
			store.queue(job, NOW);
			const lease = store.reserve(account, job, NOW);
			if (!lease) throw new Error("missing initial hold");
			const advance = (
				before: string,
				after: string,
				at: string,
				event: string,
			) =>
				store.transition(
					lease.id,
					[before],
					(row) => {
						row.state = after;
					},
					event,
					at,
				);
			if (phase !== "dispatching") {
				advance("reserved", "dispatching", NOW, "ci.Dispatching");
				advance("dispatching", "dispatched", NOW, "ci.Dispatched");
			}
			if (phase === "running")
				advance("dispatched", "claiming", NOW, "ci.Claiming");
			const prior = store.get(lease.id);
			if (!prior) throw new Error("missing previous state");
			const next = clone(ConfigurationSchema, config);
			const accountAfter = next.accounts[0];
			const offerAfter = accountAfter?.offers[0];
			if (!offerAfter || !accountAfter)
				throw new Error("missing current offer");
			clock = instant(10);
			switch (situation) {
				case "equivalent expiry":
					offerAfter.validUntil = "2026-10-31T02:00:00.000000000+02:00";
					break;
				case "changed expiry":
					offerAfter.validUntil = new Date(Date.parse(UNTIL) - 1).toISOString();
					break;
				case "one nanosecond earlier":
					offerAfter.validUntil = "2026-10-30T23:59:59.999999999Z";
					break;
				case "one nanosecond later":
					offerAfter.validUntil = "2026-10-31T00:00:00.000000001Z";
					break;
				case "reduced rate":
					offerAfter.priceMicrosPerMinute = 99;
					break;
				case "replacement payer after revocation":
					accountAfter.offers.push({
						...offerAfter,
						id: "replacement",
						providerAccountId: "owned-b",
					});
					offerAfter.enabled = false;
					break;
				case "disabled offer":
					offerAfter.enabled = false;
					break;
				case "entire timeout allocated to startup":
					accountAfter.startupMinutes = 2;
					break;
				case "insufficient startup":
					accountAfter.startupMinutes = 3;
					break;
				case "withdrawn credit":
				case "zero price with withdrawn credit":
					offerAfter.freeMinutes = 0;
					break;
				case "account overrun":
					accountAfter.spentMicros = 1;
					accountAfter.usageObservedAt = clock;
					break;
				case "at queue deadline":
					clock = instant(60000);
					break;
				case "before queue deadline":
					clock = instant(59999);
					break;
				case "parent overrun":
					settleOtherWork(parent, 101);
					break;
				case "parent fully funded":
					settleOtherWork(parent, 100);
					break;
			}
			offerAfter.observedAt = clock;
			if (situation !== "caller-funded local hold")
				store.configure(next, 1, clock);
			let allowed = false;
			try {
				allowed = !!advance(
					prior.state,
					phase,
					clock,
					"ci.HeldExecutionChecked",
				);
			} catch {}
			store.rebuild();
			const receipt =
				mode === "parent" ? parent.lookup(ciReservationId(lease)) : undefined;
			const snapshot = parent.read(clock);
			observe("journals", {
				allowed,
				dispatchTime: store.get(lease.id)?.dispatchingAt,
				state: store.get(lease.id)?.state,
				events: store
					.events()
					.filter((event) => event.type === "ci.HeldExecutionChecked").length,
				held: store.get(lease.id)?.reservedPaidMicros,
				parentHeld: snapshot.reservedMicros,
				parentStatus: receipt?.status ?? "",
				claimed: !!receipt?.executionDigest,
				settled: snapshot.spentMicros,
			});
		} catch (error) {
			observe("journals", {
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check: (_history, trace, expected) =>
		differs("journals", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "spend after the payer rejects the hold",
			law,
			history: {
				enumerated: histories.findIndex(
					(entry) => entry.situation === "parent overrun",
				),
			},
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), allowed: true },
				})),
		},
	],
});

const recoveredStates = [
	"account",
	"repository id",
	"repository name",
	"installation",
	"tenant",
	"budget",
	"period",
	"revision",
	"policy digest",
	"desired policy permits",
	"desired policy disables",
	"missing configuration",
	"selected offer",
	"selected provider",
	"selected payer",
	"selected label",
] as const;
const recoveryLaw =
	"recovered job authority is validated before the parent claim";
oracleProperty({
	id: "ci-recovered-held-authority",
	owns: ["src/store.ts#LeaseStore.authorizeHeldEffect"],
	law: {
		statement:
			"Recovered records must match the stored account, repository installation and exact financial policy. A desired provider revocation stops the effect before claiming money. The reported reason identifies the first authority that disagreed.",
		authority:
			"packages/internal/ci/README.md, durable lease identity and configuration; docs/design/shared-budget-policy.md, transaction and execution boundaries",
		limits:
			"One real reserved job, a truncated or inconsistent recovered lease record, and the original independent SQLite parent hold. Each case changes one recovered field or publishes one desired provider setting.",
	},
	histories: [...recoveredStates],
	model(change) {
		const reasons = {
			account: "account is missing",
			"repository id": "repository binding changed",
			"repository name": "repository binding changed",
			installation: "repository binding changed",
			tenant: "budget scope or runtime changed",
			budget: "budget scope or runtime changed",
			period: "budget scope or runtime changed",
			revision: "budget scope or runtime changed",
			"policy digest": "budget scope or runtime changed",
			"desired policy permits": "",
			"desired policy disables": "held offer funding changed",
			"missing configuration": "shared lease requires a stored configuration",
			"selected offer": "held offer funding changed",
			"selected provider": "held offer funding changed",
			"selected payer": "held offer funding changed",
			"selected label": "held offer funding changed",
		} satisfies Record<(typeof recoveredStates)[number], string>;
		const reason = reasons[change];
		return {
			reason: reason ? `durable policy revoked lease execution: ${reason}` : "",
			claimed: !reason,
			state: reason ? "reserved" : "running",
			held: 200,
		};
	},
	driver(change, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { parent, account, config } = createBudgetStoreFixture(cleanup);
			config.connections = [connection];
			const db = new DatabaseSync(":memory:");
			const store = new LeaseStore(":memory:", db, {
				providers: oracleProviders,
				sharedBudget: createCiSharedBudgetHooks({
					authority: parent,
					quoteLease,
					now: () => NOW,
				}),
			});
			cleanup.push(() => store.close());
			if (change !== "missing configuration") store.configure(config, 0, NOW);
			const job = create(JobSchema, {
				id: 7,
				runId: 2,
				runAttempt: 1,
				repositoryId: connection.repositoryId,
				installationId: connection.installationId,
				repository: connection.repository,
				action: "queued",
			});
			const original = store.reserve(account, job, NOW);
			if (!original) throw new Error("missing original hold");
			const restored = clone(LeaseSchema, original);
			switch (change) {
				case "selected offer":
					restored.offerId = "another-offer";
					break;
				case "selected provider":
					restored.provider = "another-provider";
					break;
				case "selected payer":
					restored.providerAccountId = "another-payer";
					break;
				case "selected label":
					restored.runsOn = "another-label";
					break;
				case "account":
					restored.accountId = "missing";
					break;
				case "repository id":
					restored.repositoryId++;
					break;
				case "repository name":
					restored.repository = "another/repository";
					break;
				case "installation":
					restored.installationId++;
					break;
				case "tenant":
					restored.budgetTenantId = "other";
					break;
				case "budget":
					restored.budgetId = "other";
					break;
				case "period":
					restored.budgetPeriodId = "other";
					break;
				case "revision":
					restored.budgetPolicyRevision = "other";
					break;
				case "policy digest":
					restored.budgetPolicyDigest = "other";
					break;
				case "desired policy permits":
				case "desired policy disables": {
					const desired = fromJsonString(
						DesiredCiPolicySchema,
						readFileSync(
							new URL(
								"../data-models/fixtures/valid/desired-policy.json",
								import.meta.url,
							),
							"utf8",
						),
					);
					desired.accountId = account.id;
					desired.tenantId = "tenant";
					desired.budgetPolicy = account.budgetPolicy;
					if (!desired.budget || !desired.providers[0])
						throw new Error("missing desired funding fixture");
					desired.budget.limitMicros = 300;
					Object.assign(desired.providers[0], {
						id: "native",
						connectionRef: "owned",
						enabled: change === "desired policy permits",
					});
					store.putControlRecord(
						`ci-policy:${account.id}`,
						account.id,
						toJsonString(DesiredCiPolicySchema, desired),
						NOW,
					);
					break;
				}
			}

			db.prepare("INSERT INTO events(body) VALUES (?)").run(
				toJsonString(
					CiEventSchema,
					create(CiEventSchema, {
						type: "ci.LeaseReserved",
						at: NOW,
						accountId: restored.accountId,
						leaseId: restored.id,
						detail: toJsonString(LeaseSchema, restored),
					}),
				),
			);
			store.rebuild();
			let reason = "";
			try {
				store.transition(
					original.id,
					["reserved"],
					(entry) => {
						entry.state = "running";
					},
					"ci.RunnerStarted",
					NOW,
				);
			} catch (e) {
				reason = e instanceof Error ? e.message : String(e);
			}
			observe("claim", {
				reason,
				claimed: !!parent.lookup(ciReservationId(original))?.executionDigest,
				state: store.get(original.id)?.state,
				held: parent.read(NOW).reservedMicros,
			});
		} catch (e) {
			observe("claim", { failure: e instanceof Error ? e.message : String(e) });
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check: (_h, trace, expected) =>
		differs("claim", recoveryLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "a different installation reuses the first hold",
			law: recoveryLaw,
			history: { enumerated: 3 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), claimed: true },
				})),
		},
	],
});

const sandboxLaw = "an existing Sandbox hold covers the complete host charge";
oracleProperty({
	id: "ci-held-sandbox-bootstrap-cost",
	owns: ["src/store.ts#LeaseStore.authorizeHeldEffect"],
	law: {
		statement:
			"A newly published fixed bootstrap charge cannot increase an existing Sandbox reservation. Both an exact charge and a one-microdollar shortfall retain the originally reserved amount.",
		authority:
			"packages/internal/ci/README.md, published Sandbox prices and complete runtime reservation",
		limits:
			"A local SQLite isolated resource, no included allocation, one independently mutable fixed bootstrap charge and an unchanged hourly card.",
	},
	histories: [0, 1],
	label: (increment) => `bootstrap charge rises by ${increment}`,
	model: (increment) => ({
		allowed: increment === 0,
		held: 7,
		state: increment === 0 ? "running" : "reserved",
	}),
	async driver(increment, observe) {
		const store = new SqliteCiStore(":memory:", { providers: oracleProviders });
		try {
			const cfg = fromJsonString(
				ConfigurationSchema,
				readFileSync(
					new URL(
						"../data-models/fixtures/valid/configuration.json",
						import.meta.url,
					),
					"utf8",
				),
			);
			const account = cfg.accounts[0];
			const offer = account?.offers[0];
			const binding = cfg.connections[0];
			if (!account || !offer || !binding)
				throw new Error("missing Sandbox configuration");
			Object.assign(account, {
				maxRuntimeMinutes: 1,
				startupMinutes: 1,
				budgetMicros: 100,
			});
			Object.assign(offer, {
				provider: "vercel",
				backend: "sandbox",
				runsOn: "sandbox",
				enabled: true,
				bridgeAcknowledged: true,
				budgetMicros: 100,
				priceMicrosPerMinute: 0,
				observedAt: NOW,
				validUntil: UNTIL,
				sandboxPricing: create(SandboxPricingSchema, {
					vcpus: 1,
					memoryMb: 2048,
					cpuMicrosPerVcpuHour: 1,
					memoryMicrosPerGbHour: 1,
					creationMicros: 1,
					maxEgressBytes: 1,
					egressMicrosPerGb: 1,
					proxyMicrosPerGb: 1,
					proxyFixedMicros: 1,
					bootstrapFixedMicros: 1,
					networkHeadroomBytes: 1,
				}),
			});
			await store.configure(cfg, 0, NOW);
			const demand = create(JobSchema, {
				id: 3,
				runId: 2,
				runAttempt: 1,
				isolatedRequired: true,
				repository: binding.repository,
				repositoryId: binding.repositoryId,
				installationId: binding.installationId,
				action: "queued",
			});
			const lease = await store.reserve(account, demand, NOW);
			if (!lease || !offer.sandboxPricing)
				throw new Error("missing Sandbox hold");
			offer.sandboxPricing.bootstrapFixedMicros += increment;
			await store.configure(cfg, 1, NOW);
			let allowed = false;
			try {
				allowed = !!(await store.transition(
					lease.id,
					["reserved"],
					(entry) => {
						entry.state = "running";
					},
					"ci.RunnerStarted",
					NOW,
				));
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!error.message.includes("held offer funding changed")
				)
					throw error;
			}
			const saved = await store.get(lease.id);
			observe("execution", {
				allowed,
				held: saved?.reservedPaidMicros,
				state: saved?.state,
			});
		} catch (e) {
			observe("execution", {
				failure: e instanceof Error ? e.message : String(e),
			});
		} finally {
			store.close();
		}
	},
	check: (_h, trace, expected) =>
		differs("execution", sandboxLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "charge the new startup rate to the old hold",
			law: sandboxLaw,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), allowed: true },
				})),
		},
	],
});
