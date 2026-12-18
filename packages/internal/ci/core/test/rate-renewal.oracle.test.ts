import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
	clone,
	create,
	equals,
	fromJsonString,
	toJsonString,
} from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	CiEventSchema,
	ConfigurationSchema,
	ConfigurationStateSchema,
	JobSchema,
	OfferSchema,
	SandboxAllowanceSchema,
	SandboxPricingSchema,
} from "../src/_generated/ci_pb.js";
import { parseConfiguration } from "../src/config.js";
import { SqliteCiStore } from "../src/sqlite-store.js";
import { LeaseStore } from "../src/store.js";

const minute = 60_000;
const day = 24 * 60 * minute;
const at = (ms: number) =>
	new Date(Date.UTC(2026, 9, 27, 12) + ms).toISOString();
const source = "https://vercel.com/docs/sandbox/pricing";
const law = "rate renewal preserves financial liability";
const basis = parseConfiguration(
	readFileSync(
		new URL(
			"../data-models/fixtures/valid/configuration.json",
			import.meta.url,
		),
		"utf8",
	),
	oracleProviders,
);
function unitRateCard() {
	return create(SandboxPricingSchema, {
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
	});
}
const publications = [
	"full reservation window",
	"short by one millisecond",
	"five-minute check and 24-hour expiry",
	"stale check",
	"future check",
	"24 hours plus one millisecond",
	"24 hours plus one nanosecond",
	"check one nanosecond in the future",
	"check one nanosecond too old",
	"extends prior expiry by one nanosecond",
	"unchanged expiry",
	"expires now",
	"different source",
	"unknown offer",
	"existing non-Sandbox payer",
	"unknown account",
	"stale revision",
	"credit entitlement",
	"malformed check",
	"malformed expiry",
	"malformed reporting time",
] as const;
const invalidOffers = new Set<(typeof publications)[number]>([
	"unchanged expiry",
	"different source",
	"unknown offer",
	"existing non-Sandbox payer",
	"unknown account",
	"credit entitlement",
]);
const financing = ["exactly funded", "account short", "payer short"] as const;
const histories = publications.flatMap((publication) =>
	financing.map((funds) => ({ publication, funds })),
);

oracleProperty({
	id: "sandbox-rate-renewal",
	owns: ["src/store.ts#LeaseStore.reattestRate"],
	law: {
		statement:
			"Renewing a published, zero-credit Sandbox price changes only its expiry. A second reservation needs the full time window and enough money after the first hold and recorded spend at both ceilings.",
		authority:
			"packages/ci-gh-actions/README.md, rate reattestation and Apply routing and budgets",
		limits:
			"One native payer, a two-minute job, two slots, one live SQLite hold and a second independent job. Publication freshness, expiry, entitlement, identity, revision and funding are varied independently.",
	},
	histories: { enumerated: histories },
	label: ({ publication, funds }) => `${publication}, ${funds}`,
	model({ publication, funds }) {
		const fullWindow =
			publication === "full reservation window" ||
			publication === "five-minute check and 24-hour expiry";
		const renewed =
			fullWindow ||
			publication === "short by one millisecond" ||
			publication === "extends prior expiry by one nanosecond";
		return {
			renewed,
			refusal: renewed
				? null
				: publication === "stale revision"
					? "configuration revision conflict"
					: invalidOffers.has(publication)
						? "invalid rate attestation offer"
						: "invalid rate attestation time",
			revision: renewed ? 2 : 1,
			updatedAt: renewed ? at(0) : at(-5 * minute),
			receiptMatches: true,
			auditMatches: true,
			preservesTerms: true,
			expiryMatches: true,
			firstHold: 7,
			secondHold: fullWindow && funds === "exactly funded" ? 7 : null,
		};
	},
	async driver({ publication, funds }, observe) {
		const store = new SqliteCiStore(":memory:", { providers: oracleProviders });
		try {
			const config = clone(ConfigurationSchema, basis);
			const account = config.accounts[0];
			const offer = account?.offers[0];
			if (!account || !offer) throw new Error("missing example payer");
			const oldExpiry = at(publication === "expires now" ? -minute : minute);
			Object.assign(account, {
				maxRuntimeMinutes: 1,
				startupMinutes: 1,
				usageObservedAt: at(-10 * minute),
				spentMicros: 3,
				budgetMicros: funds === "account short" ? 16 : 17,
			});

			Object.assign(offer, {
				id: "sandbox",
				provider: "vercel",
				backend: "sandbox",
				providerAccountId: "native-team",
				enabled: true,
				bridgeAcknowledged: true,
				concurrency: 2,
				observedAt: at(-10 * minute),
				validUntil: oldExpiry,
				sourceUrl: source,
				priceMicrosPerMinute: 0,
				spentMicros: 5,
				budgetMicros: funds === "payer short" ? 18 : 19,
				sandboxPricing: unitRateCard(),
			});
			if (publication === "credit entitlement")
				offer.sandboxAllowance = create(SandboxAllowanceSchema, {
					proxyControlCalls: 1,
				});
			if (publication === "existing non-Sandbox payer") {
				const bridge = clone(OfferSchema, offer);
				bridge.id = "bridge";
				bridge.provider = "github";
				bridge.backend = "gh-actions";
				delete bridge.sandboxPricing;
				account.offers.push(bridge);
			}
			const before = await store.configure(config, 0, at(-5 * minute));
			const job = create(JobSchema, {
				id: 1,
				runId: 10,
				runAttempt: 1,
				repositoryId: 1,
				repository: "example/repository",
				installationId: 1,
				isolatedRequired: true,
				action: "queued",
			});
			const first = await store.reserve(account, job, at(-4 * minute), 1);
			if (!first || !before.configuration)
				throw new Error("missing initial funded reservation");
			const cursor = await store.journalHead();
			const input = {
				accountId: account.id,
				offerId: offer.id,
				sourceUrl: source,
				checkedAt: at(0),
				validUntil: at(2 * minute),
			};
			let revision = 1;
			let reported = at(0);
			switch (publication) {
				case "full reservation window":
				case "credit entitlement":
					break;
				case "short by one millisecond":
					input.validUntil = at(2 * minute - 1);
					break;
				case "five-minute check and 24-hour expiry":
					input.checkedAt = at(-5 * minute);
					input.validUntil = at(day - 5 * minute);
					break;
				case "stale check":
					input.checkedAt = at(-5 * minute - 1);
					break;
				case "future check":
					input.checkedAt = at(1);
					break;
				case "24 hours plus one nanosecond":
					input.validUntil = at(day).replace("Z", "000001Z");
					break;
				case "check one nanosecond in the future":
					input.checkedAt = at(0).replace("Z", "000001Z");
					break;
				case "check one nanosecond too old":
					reported = at(0).replace("Z", "000001Z");
					input.checkedAt = at(-5 * minute);
					break;
				case "extends prior expiry by one nanosecond":
					input.validUntil = oldExpiry.replace("Z", "000001Z");
					break;
				case "24 hours plus one millisecond":
					input.validUntil = at(day + 1);
					break;
				case "unchanged expiry":
					input.validUntil = oldExpiry;
					break;
				case "expires now":
					input.validUntil = at(0);
					break;
				case "different source":
					input.sourceUrl = "https://example.invalid/rates";
					break;
				case "existing non-Sandbox payer":
					input.offerId = "bridge";
					break;
				case "unknown offer":
					input.offerId = "other-offer";
					break;
				case "unknown account":
					input.accountId = "other-account";
					break;
				case "stale revision":
					revision = 2;
					break;
				case "malformed check":
					input.checkedAt = "invalid";
					break;
				case "malformed expiry":
					input.validUntil = "invalid";
					break;
				case "malformed reporting time":
					reported = "invalid";
					break;
			}
			let refusal: string | null = null;
			const receipt = await store
				.reattestRate(input, revision, reported)
				.catch((error: Error) => {
					refusal = error.message;
					return null;
				});
			const renewed = receipt !== null;
			const saved = await store.configuration();
			if (!saved?.configuration) {
				observe("renewal", "missing published state");
				return;
			}
			const terms = clone(ConfigurationSchema, saved.configuration);
			const storedOffer = terms.accounts[0]?.offers[0];
			if (!storedOffer) throw new Error("missing saved payer");
			const expiryMatches =
				storedOffer.validUntil === (renewed ? input.validUntil : oldExpiry);
			storedOffer.validUntil = oldExpiry;
			const page = await store.eventsSince({
				accountId: account.id,
				after: cursor,
				limit: 10,
			});
			const audit = page.events
				.map((entry) => entry.event)
				.filter((event) => event?.type === "ci.RateReattested");
			const auditMatches = renewed
				? audit.length === 1 &&
					audit[0]?.at === reported &&
					audit[0].accountId === account.id &&
					isDeepStrictEqual(JSON.parse(audit[0].detail || "null"), {
						offerId: offer.id,
						sourceUrl: source,
						checkedAt: input.checkedAt,
						oldValidUntil: oldExpiry,
						validUntil: input.validUntil,
					})
				: audit.length === 0;
			const second = await store.reserve(account, { ...job, id: 2 }, at(0));
			observe("renewal", {
				renewed,
				refusal,
				revision: saved.revision,
				updatedAt: saved.updatedAt,
				receiptMatches:
					receipt === null ||
					(!!receipt && equals(ConfigurationStateSchema, receipt, saved)),
				preservesTerms: equals(
					ConfigurationSchema,
					before.configuration,
					terms,
				),
				expiryMatches,
				auditMatches,
				firstHold: (await store.get(first.id))?.reservedPaidMicros,
				secondHold: second?.reservedPaidMicros ?? null,
			});
		} catch (error) {
			observe(
				"renewal",
				error instanceof Error ? error.message : String(error),
			);
		} finally {
			store.close();
		}
	},
	check(_history, trace, expected) {
		return differs("renewal", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "forgetting the existing hold",
			law,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), secondHold: 7 },
				})),
		},
	],
});

const observed = "2026-10-27T11:59:00.000000005Z";
const observationTimes = {
	"same instant": "2026-10-27T13:59:00.000000005+02:00",
	"new observation": "2026-10-27T11:59:00.000000006Z",
	"older observation": "2026-10-27T11:59:00.000000004Z",
	"future observation": "2026-10-27T12:00:00.000000001Z",
} as const;
const amendments = [
	"unchanged",
	"increase bootstrap",
	"decrease bootstrap",
	"CPU rate",
	"RAM rate",
	"creation fee",
	"egress rate",
	"proxy rate",
	"proxy fixed fee",
	"raise bootstrap with lower native fee",
	"provider spend",
	"account spend",
	"unchanged account usage",
	"rename payer offer",
	"host price",
	"expiry by one nanosecond",
	"evidence source",
	"resource allowance",
	"retain resource allowance",
	"revise resource allowance",
	"drop resource allowance",
	"host without a rate card",
	"native host credit",
	"host becomes sandbox",
	"sandbox becomes host",
] as const;
const clocks = [
	"same instant",
	"new observation",
	"older observation",
	"future observation",
] as const;
const amendmentsLaw = "immutability of published provider charges";
oracleProperty({
	id: "ci-observed-sandbox-pricing",
	owns: [
		"src/store.ts#LeaseStore.configure",
		"src/store.ts#preservesObservedSandboxPricing",
	],
	law: {
		statement:
			"A published provider observation fixes its native prices, usage, allowance, expiry and source. The operator may raise the bootstrap estimate immediately. Lowering it or replacing native evidence requires a newer observation at or before publication.",
		authority:
			"packages/internal/ci/README.md, Sandbox pricing; packages/ci-gh-actions/README.md, observation freshness; LeaseStore.configure policy for the operator bootstrap estimate",
		limits:
			"One native payer, one configuration replacement and journal rebuild. The observation instants are one nanosecond apart, with an equivalent spelling at UTC+02:00.",
	},
	histories: {
		enumerated: amendments.flatMap((change) =>
			clocks.map((clock) => ({ change, clock })),
		),
	},
	label: ({ change, clock }) => `${change}, ${clock}`,
	model({ change, clock }) {
		const administrative =
			change === "unchanged" ||
			change === "unchanged account usage" ||
			change === "retain resource allowance" ||
			change === "increase bootstrap" ||
			change === "host without a rate card";
		const accepted =
			clock === "new observation" ||
			(clock === "same instant" && administrative);
		let sameInstantRefusal = null;
		if (!accepted && clock === "same instant") {
			switch (change) {
				case "account spend":
					sameInstantRefusal =
						"account usage facts require a newer observation";
					break;
				case "rename payer offer":
					sameInstantRefusal =
						"provider identity rename or revival requires a new native usage observation covering history";
					break;
				default:
					sameInstantRefusal =
						"provider usage facts require a newer observation";
			}
		}
		return {
			accepted,
			sameInstantRefusal,
			revision: accepted ? 2 : 1,
			exactTerms: true,
			replays: true,
		};
	},
	driver({ change, clock }, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const config = clone(ConfigurationSchema, basis);
			const account = config.accounts[0];
			const offer = account?.offers[0];
			if (!offer || !account) throw new Error("missing payer fixture");
			account.usageObservedAt = observed;
			offer.observedAt = observed;
			offer.validUntil = "2026-10-28T12:00:00.000000005Z";
			if (
				change !== "host without a rate card" &&
				change !== "native host credit" &&
				change !== "host becomes sandbox"
			) {
				offer.provider = "vercel";
				offer.backend = "sandbox";
				offer.sandboxPricing = unitRateCard();
				offer.sandboxPricing.bootstrapFixedMicros = 2;
				offer.sandboxPricing.creationMicros = 2;
			}
			if (
				change === "revise resource allowance" ||
				change === "retain resource allowance" ||
				change === "drop resource allowance"
			)
				offer.sandboxAllowance = create(SandboxAllowanceSchema, {
					creations: 1,
				});
			const original = store.configure(config, 0, at(0));
			const submitted = clone(ConfigurationSchema, config);
			const updatedAccount = submitted.accounts[0];
			const changed = updatedAccount?.offers[0];
			if (!changed || !updatedAccount)
				throw new Error("missing submitted payer");
			if (change === "account spend" || change === "unchanged account usage")
				updatedAccount.usageObservedAt = observationTimes[clock];
			else changed.observedAt = observationTimes[clock];
			if (change === "host becomes sandbox") {
				changed.provider = "vercel";
				changed.backend = "sandbox";
				changed.sandboxPricing = unitRateCard();
			}
			if (change === "sandbox becomes host") {
				changed.provider = "github";
				changed.backend = "gh-actions";
				delete changed.sandboxPricing;
			}
			if (change === "native host credit") changed.freeMinutes++;
			if (change === "revise resource allowance")
				changed.sandboxAllowance = create(SandboxAllowanceSchema, {
					creations: 2,
				});
			if (change === "drop resource allowance") delete changed.sandboxAllowance;
			const card = changed.sandboxPricing;
			if (card) {
				switch (change) {
					case "increase bootstrap":
						card.bootstrapFixedMicros++;
						break;
					case "decrease bootstrap":
						card.bootstrapFixedMicros--;
						break;
					case "CPU rate":
						card.cpuMicrosPerVcpuHour++;
						break;
					case "RAM rate":
						card.memoryMicrosPerGbHour++;
						break;
					case "creation fee":
						card.creationMicros++;
						break;
					case "egress rate":
						card.egressMicrosPerGb++;
						break;
					case "proxy rate":
						card.proxyMicrosPerGb++;
						break;
					case "proxy fixed fee":
						card.proxyFixedMicros++;
						break;
					case "raise bootstrap with lower native fee":
						card.bootstrapFixedMicros++;
						card.creationMicros--;
						break;
					case "account spend":
						updatedAccount.spentMicros++;
						break;
					case "rename payer offer":
						changed.id = "renamed";
						break;
					case "provider spend":
						changed.spentMicros++;
						break;
					case "host price":
						changed.priceMicrosPerMinute++;
						break;
					case "expiry by one nanosecond":
						changed.validUntil = "2026-10-28T12:00:00.000000006Z";
						break;
					case "evidence source":
						changed.sourceUrl = "https://example.com/updated-rate-evidence";
						break;
					case "resource allowance":
						changed.sandboxAllowance = create(SandboxAllowanceSchema, {
							creations: 1,
						});
						break;
				}
			}
			let accepted = true;
			let refusal: string | null = null;
			try {
				store.configure(submitted, 1, at(0));
			} catch (error) {
				refusal = error instanceof Error ? error.message : String(error);
				accepted = false;
			}
			const stored = store.configuration();
			store.rebuild();
			const rebuilt = store.configuration();
			const expectedTerms = accepted ? submitted : original.configuration;
			observe("publication", {
				accepted,
				sameInstantRefusal: clock === "same instant" ? refusal : null,
				revision: stored?.revision,
				exactTerms:
					!!stored?.configuration &&
					!!expectedTerms &&
					equals(ConfigurationSchema, stored.configuration, expectedTerms),
				replays:
					!!stored &&
					!!rebuilt &&
					equals(ConfigurationStateSchema, stored, rebuilt),
			});
		} catch (error) {
			observe(
				"publication",
				error instanceof Error ? error.message : String(error),
			);
		} finally {
			store.close();
		}
	},
	check(_history, trace, expected) {
		return (
			differs("publication", amendmentsLaw, trace[0]?.value, expected) ?? pass
		);
	},
	calibrations: [
		{
			name: "funding an undisclosed native fee change",
			law: amendmentsLaw,
			history: { enumerated: 12 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), accepted: true },
				})),
		},
	],
});

const maximumRevision = 0xffff_ffff;
const revisionLaw =
	"rate renewal needs a published revision with a representable successor";
const firstRenewalAt = "2026-10-27T12:00:01.234567890Z";
const secondRenewalAt = "2026-10-27T12:00:02.345000001Z";
const revisions = [
	{ saved: null, submitted: 0 },
	{ saved: null, submitted: 1 },
	{ saved: 0, submitted: 0 },
	{ saved: 1, submitted: 0 },
	{ saved: 1, submitted: 1 },
	{ saved: maximumRevision - 1, submitted: maximumRevision - 1 },
	{ saved: maximumRevision, submitted: maximumRevision - 1 },
	{ saved: maximumRevision, submitted: maximumRevision },
	{ saved: 1, submitted: 1, renewAgain: true },
];

oracleProperty({
	id: "sandbox-renewal-revision",
	owns: ["src/store.ts#LeaseStore.reattestRate"],
	law: {
		statement:
			"Renewal begins at an existing positive configuration revision. Each committed revision and both journal events retain its full receipt timestamp after replay. A stale writer or exhausted counter leaves the price, revision and journal intact.",
		authority:
			"packages/internal/ci/README.md, Apply routing and budgets and ConfigurationState; packages/internal/ci/data-models/ci.cue, #ConfigurationState; CI protobuf uint32 revision",
		limits:
			"A fresh SQLite store or a replayed checkpoint covers initial, stale, zero, last-available and exhausted revisions while the native rate attestation itself remains valid.",
	},
	histories: revisions,
	label: ({ saved, submitted, renewAgain }) =>
		`saved ${saved ?? "none"}, submitted ${submitted}${renewAgain ? ", then a second renewal" : ""}`,
	model({ saved, submitted, renewAgain }) {
		const outcome =
			submitted !== (saved ?? 0)
				? "configuration revision conflict"
				: !saved || saved === maximumRevision
					? "invalid configuration revision"
					: "renewed";
		const receipts =
			outcome !== "renewed"
				? []
				: renewAgain
					? [firstRenewalAt, secondRenewalAt]
					: [firstRenewalAt];
		return {
			outcome,
			revision: saved === null ? null : saved + receipts.length,
			updatedAt: receipts.at(-1) ?? (saved === null ? null : at(0)),
			validUntil: saved === null ? null : at((1 + receipts.length) * minute),
			appended: receipts.flatMap((received, index) => [
				{
					type: "ci.ConfigurationChanged",
					at: received,
					revision: submitted + index + 1,
					updatedAt: received,
				},
				{ type: "ci.RateReattested", at: received },
			]),
		};
	},
	driver({ saved, submitted, renewAgain }, observe) {
		const db = new DatabaseSync(":memory:");
		const store = new LeaseStore(":memory:", db, {
			providers: oracleProviders,
		});
		try {
			if (saved !== null) {
				const config = clone(ConfigurationSchema, basis);
				const offer = config.accounts[0]?.offers[0];
				if (!offer) throw new Error("missing example offer");
				Object.assign(offer, {
					id: "sandbox",
					provider: "vercel",
					backend: "sandbox",
					priceMicrosPerMinute: 0,
					sandboxPricing: unitRateCard(),
					sourceUrl: source,
					validUntil: at(minute),
					observedAt: at(0),
				});
				if (saved === 1) {
					store.configure(config, 0, at(0));
				} else {
					const detail = toJsonString(
						ConfigurationStateSchema,
						create(ConfigurationStateSchema, {
							revision: saved,
							updatedAt: at(0),
							configuration: config,
						}),
					);
					const event = create(CiEventSchema, {
						type: "ci.ConfigurationChanged",
						at: at(0),
						detail,
					});
					db.prepare("INSERT INTO events(body) VALUES (?)").run(
						toJsonString(CiEventSchema, event),
					);
					store.rebuild();
				}
			}
			const head = store.events().length;
			let outcome = "renewed";
			try {
				store.reattestRate(
					{
						accountId: "example",
						offerId: "sandbox",
						checkedAt: at(0),
						validUntil: at(2 * minute),
						sourceUrl: source,
					},
					submitted,
					firstRenewalAt,
				);
				if (renewAgain)
					store.reattestRate(
						{
							accountId: "example",
							offerId: "sandbox",
							checkedAt: at(0),
							validUntil: at(3 * minute),
							sourceUrl: source,
						},
						submitted + 1,
						secondRenewalAt,
					);
			} catch (error) {
				outcome = error instanceof Error ? error.message : "unreadable renewal";
			}
			for (const stage of ["committed", "replayed"]) {
				try {
					if (stage === "replayed") store.rebuild();
					const state = store.configuration();
					observe(stage, {
						outcome,
						revision: state?.revision ?? null,
						updatedAt: state?.updatedAt ?? null,
						validUntil:
							state?.configuration.accounts[0]?.offers[0]?.validUntil ?? null,
						appended: store
							.events()
							.slice(head)
							.map((event) => {
								const receipt = { type: event.type, at: event.at };
								if (event.type !== "ci.ConfigurationChanged") return receipt;
								const published = fromJsonString(
									ConfigurationStateSchema,
									event.detail,
								);
								return {
									...receipt,
									revision: published.revision,
									updatedAt: published.updatedAt,
								};
							}),
					});
				} catch (error) {
					observe(stage, {
						unreadable:
							error instanceof Error ? error.message : "unreadable projection",
					});
				}
			}
		} finally {
			store.close();
		}
	},
	check(_history, trace, expected) {
		return (
			differs(
				"publication",
				revisionLaw,
				trace.map((entry) => entry.value),
				[expected, expected],
			) ?? pass
		);
	},
	calibrations: [
		{
			name: "a terminal revision produced an unrepresentable successor",
			law: revisionLaw,
			history: { enumerated: 7 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), revision: maximumRevision + 1 },
				})),
		},
	],
});
