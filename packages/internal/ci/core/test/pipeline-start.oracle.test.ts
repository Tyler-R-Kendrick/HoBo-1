import { join } from "node:path";
import { clone } from "@bufbuild/protobuf";
import { BudgetAdmissionDeniedError } from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import desired from "../data-models/fixtures/valid/desired-policy.json" with {
	type: "json",
};
import {
	ConfigurationSchema,
	PipelineSchema,
} from "../src/_generated/ci_pb.js";
import {
	ciReservationId,
	createCiSharedBudgetHooks,
} from "../src/shared-budget.js";
import { LeaseStore } from "../src/store.js";
import {
	createBudgetStoreFixture,
	NOW,
	quoteLease,
} from "./fixtures/shared-budget-store.js";

const modes = [
	"exact",
	"equivalent offer expiry",
	"offer expiry amended by one nanosecond",
	"one micro short",
	"reserve outside funding window",
	"start at funding boundary",
	"start crosses boundary",
	"native mutation crosses boundary",
	"foreign pipeline id",
	"changed step",
	"unbound offer",
	"foreign account",
	"foreign caller",
] as const;
type Mode = (typeof modes)[number];
type History = { mode: Mode; rate: number };
const windowStart = Date.parse(NOW);
const liabilityMs = 2 * 60000;
const law = "a pipeline starts only within its own funded hold";
const instant = (offset: number) =>
	new Date(windowStart + offset).toISOString();

oracleProperty({
	id: "pipeline-start-funding",

	work: { ratio: 1.08 },
	owns: [
		"src/store.ts#pipelineInputDigest",
		"src/store.ts#LeaseStore.reservePipeline",
		"src/store.ts#LeaseStore.authorizePipelineStart",
	],
	law: {
		statement:
			"Only the originally admitted pipeline can use its hold. Its full start-up and work must fit the payer's remaining funds and the half-open funding window. Exact replays keep one hold; a different invocation cannot spend or cancel it.",
		authority:
			"docs/design/shared-budget-policy.md, funding windows and financial plan identity; packages/internal/ci/README.md, durable native pipeline admission",
		limits:
			"One pipeline, one real GitHub payer, two independent SQLite journals and a one-minute job with one minute of startup. The parent has a separate external commitment.",
	},
	histories: {
		arbitrary: fc.record({
			mode: fc.constantFrom(...modes),
			rate: fc.integer({ min: 1, max: 149 }),
		}),
		bases: 1,
		runs: 6,
		fixedSeeds: [81719],
		states: [...modes],
		constructed: modes.map((mode) => ({
			name: mode,
			enters: [mode],
			build: (h: History) => ({ ...h, mode }),
		})),
	},
	label: ({ mode, rate }) => `${mode}, ${rate} micros per minute`,
	model({ mode, rate }) {
		const admitted = ![
			"one micro short",
			"reserve outside funding window",
			"unbound offer",
		].includes(mode);
		const authorized =
			mode === "exact" ||
			mode === "start at funding boundary" ||
			mode === "equivalent offer expiry";
		const uncertain = mode === "native mutation crosses boundary";
		const revoked =
			uncertain ||
			mode === "start crosses boundary" ||
			mode === "offer expiry amended by one nanosecond";
		return {
			admitted,
			replay: admitted,
			authorized,
			leases: Number(admitted),
			reserved: Number(admitted),
			state: admitted
				? uncertain
					? "uncertain"
					: revoked
						? "cancelled"
						: "reserved"
				: "absent",
			revoked: Number(revoked),
			parent: admitted ? (uncertain ? "uncertain" : "held") : "absent",
			period: admitted ? "p1" : "",
			bound: admitted ? rate * 2 : 0,
			payer: admitted ? "github:owned" : "",
			claimed: authorized,
			spent: 0,
		};
	},
	driver({ mode, rate }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { parent, account, config, pipeline, directory } =
				createBudgetStoreFixture(cleanup);
			const offer = account.offers[0];
			if (!offer || !account.budgetPolicy)
				throw new Error("missing fixture offer or policy");
			offer.priceMicrosPerMinute = rate;
			account.budgetPolicy = {
				...account.budgetPolicy,
				periodKind: "fixed-window",
				periodStartsAtMs: windowStart,
				periodEndsAtMs:
					windowStart +
					liabilityMs +
					(mode === "reserve outside funding window" ? -1 : 500),
			};
			const ledger = parent.read(NOW);
			ledger.externalCommittedMicros =
				300 - rate * 2 + Number(mode === "one micro short");
			parent.configure(ledger, ledger.seq, NOW);
			let clock = NOW;
			const options = {
				sharedBudget: createCiSharedBudgetHooks({
					authority: parent,
					quoteLease,
					now: () => clock,
				}),
			};
			const path = join(directory, "ci.sqlite");
			let store = new LeaseStore(path, undefined, {
				providers: oracleProviders,
				...options,
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const allowed = mode === "unbound offer" ? ["elsewhere"] : ["native"];
			const lease = store.reservePipeline(account, pipeline, allowed, NOW);
			store.close();
			store = new LeaseStore(path, undefined, {
				providers: oracleProviders,
				...options,
			});
			const repeated = store.reservePipeline(
				account,
				clone(PipelineSchema, pipeline),
				allowed,
				NOW,
			);
			let authorized = false;
			if (lease) {
				if (
					mode === "equivalent offer expiry" ||
					mode === "offer expiry amended by one nanosecond"
				) {
					offer.validUntil =
						mode === "equivalent offer expiry"
							? "2026-10-31T01:00:00.000000000+01:00"
							: "2026-10-31T00:00:00.000000001Z";
					offer.observedAt = instant(1);
					store.configure(config, 1, offer.observedAt);
				}
				const presented = clone(PipelineSchema, pipeline);
				if (mode === "foreign pipeline id") presented.id = "another-pipeline";
				if (mode === "changed step") {
					const step = presented.steps[0];
					if (!step) throw new Error("missing fixture step");
					step.argv = ["different-command"];
				}
				if (mode === "foreign account") presented.accountId = "another-account";
				clock = instant(
					mode === "start at funding boundary"
						? 500
						: mode.includes("crosses boundary")
							? 501
							: mode.includes("offer expiry")
								? 1
								: 0,
				);
				authorized = store.authorizePipelineStart(
					lease.id,
					mode === "foreign caller" ? { ...account, id: "different" } : account,
					presented,
					clock,
					mode === "native mutation crosses boundary"
						? "native-mutation"
						: "before-open",
				);
			}
			const receipt = lease && parent.lookup(ciReservationId(lease));
			observe("financial journals", {
				admitted: !!lease,
				replay: !!lease && repeated?.id === lease.id,
				authorized,
				leases: store.all().length,
				reserved: store
					.events()
					.filter((event) => event.type === "ci.LeaseReserved").length,
				state: lease ? store.get(lease.id)?.state : "absent",
				revoked: store
					.events()
					.filter((event) => event.type === "ci.AdmissionRevoked").length,
				parent: receipt?.status ?? "absent",
				period: receipt?.identity?.periodId ?? "",
				bound: parent.read(clock).reservedMicros,
				payer: receipt?.providerAccounts[0]?.providerAccountId ?? "",
				claimed: !!receipt?.executionDigest,
				spent: parent.read(clock).spentMicros,
			});
		} catch (error) {
			observe("financial journals", {
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	reached: ({ mode }) => [mode],
	check: (_h, trace, expected) =>
		differs("financial journals", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "allow a substituted command",
			law,
			history: { constructed: "changed step" },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { ...Object(t.value), authorized: true },
				})),
		},
	],
});

type Command =
	| "reserve"
	| "start"
	| "start at deadline"
	| "reserve at deadline"
	| "wrong account"
	| "over timeout"
	| "exact timeout"
	| "change input"
	| "neighbor"
	| "run"
	| "complete"
	| "cancel"
	| "remove account"
	| "disable entitlement"
	| "enable entitlement"
	| "detach parent"
	| "rebuild"
	| "native at deadline"
	| "disable held offer"
	| "read hold";
type Setup =
	| "local"
	| "unconfigured"
	| "scoped"
	| "no parent"
	| "scoped without queue limit"
	| "denied first payer"
	| "broken parent"
	| "narrow runtime"
	| "disabled provider"
	| "no offers"
	| "native bound"
	| "free minutes"
	| "equally priced payers";
type Action = readonly [Command, string];
function scenario(name: string, setup: Setup, ...steps: Action[]) {
	return { name, setup, steps };
}

const admissionCases = [
	scenario(
		"caller account before configuration",
		"unconfigured",
		["reserve", "native/1"],
		["start", "authorized"],
	),
	scenario(
		"removed account",
		"local",
		["remove account", ""],
		["reserve", "absent"],
	),
	scenario(
		"foreign scope and excess duration",
		"local",
		["wrong account", "invalid scope"],
		["over timeout", "invalid scope"],
	),
	scenario(
		"inclusive runtime limit",
		"local",
		["exact timeout", "native/1"],
		["start", "authorized"],
	),
	scenario(
		"charge requested runtime",
		"narrow runtime",
		["reserve", "native/1"],
		["start", "authorized"],
	),
	scenario("unbound providers", "no offers", ["reserve", "absent"]),
	scenario("disabled offer", "disabled provider", ["reserve", "absent"]),
	scenario(
		"authored entitlement",
		"local",
		["disable entitlement", ""],
		["reserve", "absent"],
		["enable entitlement", ""],
		["reserve", "native/1"],
		["start", "authorized"],
		["disable entitlement", ""],
		["start", "cancelled"],
	),
	scenario(
		"replayed completed work",
		"local",
		["reserve", "native/1"],
		["run", ""],
		["complete", ""],
		["rebuild", ""],
		["reserve", "same/completed"],
		["start", "completed"],
	),
	scenario(
		"changed invocation",
		"local",
		["reserve", "native/1"],
		["change input", "different input"],
		["neighbor", "native/1"],
		["reserve", "same/reserved"],
	),
	scenario(
		"cancelled work gets a new attempt",
		"local",
		["reserve", "native/1"],
		["cancel", ""],
		["rebuild", ""],
		["reserve", "native/2"],
	),
	scenario("parent required for financial admission", "no parent", [
		"reserve",
		"absent",
	]),
	scenario(
		"missing parent refuses to claim a funded lease",
		"scoped without queue limit",
		["reserve", "native/1"],
		["detach parent", ""],
		["start", "refused/reserved"],
	),
	scenario(
		"queue deadlines exclude the boundary",
		"scoped",
		["reserve", "native/1"],
		["start at deadline", "cancelled"],
		["rebuild", ""],
		["reserve at deadline", "absent"],
	),
	scenario(
		"unacknowledged native allocation keeps its hold",
		"scoped",
		["reserve", "native/1"],
		["detach parent", ""],
		["native at deadline", "uncertain"],
	),
	scenario("parent denial tries the next allowed payer", "denied first payer", [
		"reserve",
		"second/1",
	]),
	scenario("parent failure cannot fall through", "broken parent", [
		"reserve",
		"parent unavailable",
	]),
	scenario(
		"strict parent admits a verified native bound",
		"native bound",
		["reserve", "native/1"],
		["start", "authorized"],
	),
	scenario(
		"native free minutes stay on the hold",
		"free minutes",
		["reserve", "native/1"],
		["rebuild", ""],
		["read hold", "1 free, 10 paid"],
	),
	scenario(
		"a spare payer cannot authorize the revoked hold",
		"equally priced payers",
		["reserve", "native/1"],
		["disable held offer", ""],
		["start", "cancelled"],
	),
];

const admissionLaw =
	"a pipeline needs current entitlement and a unique funded attempt";
oracleProperty({
	id: "pipeline-entitlement-and-replay",
	owns: [
		"src/store.ts#LeaseStore.reservePipeline",
		"src/store.ts#LeaseStore.authorizePipelineStart",
	],
	law: {
		statement:
			"Each reservation obeys the durable account, allowed provider, requested runtime and parent. A completed or live invocation can be replayed, only a cancelled invocation can be retried, and start rechecks the current entitlement.",
		authority:
			"packages/internal/ci/README.md, native pipeline admission and retry; docs/design/shared-budget-policy.md, shared parent admission and queue windows",
		limits:
			"SQLite holds for native GitHub jobs, with up to two payers. Provider execution is represented by recorded lifecycle transitions.",
	},
	histories: admissionCases,
	label: ({ name }) => name,
	model: ({ steps }) => steps.map(([, expected]) => expected),
	driver({ setup, steps }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const {
				parent,
				account,
				config,
				pipeline: fixturePipeline,
				directory,
			} = createBudgetStoreFixture(
				cleanup,
				setup === "native bound" ? "strict" : "conservative",
			);
			const pipeline = clone(PipelineSchema, fixturePipeline);
			const scoped = [
				"scoped",
				"scoped without queue limit",
				"native bound",
				"no parent",
				"denied first payer",
				"broken parent",
			].includes(setup);
			const first = account.offers[0];
			if (!first || !account.budgetPolicy)
				throw new Error("missing pipeline fixtures");
			if (!scoped) account.budgetPolicy = undefined;
			else if (setup === "scoped without queue limit")
				account.budgetPolicy.constraints = [];
			first.priceMicrosPerMinute = 10;
			if (setup === "narrow runtime") {
				account.maxRuntimeMinutes = 5;
				account.budgetMicros = 20;
			}
			if (setup === "disabled provider") first.enabled = false;
			if (setup === "free minutes") first.freeMinutes = 1;
			if (setup === "denied first payer" || setup === "equally priced payers")
				account.offers.push({
					...first,
					id: "second",
					providerAccountId: "owned-b",
					priceMicrosPerMinute: setup === "denied first payer" ? 11 : 10,
				});
			const real = createCiSharedBudgetHooks({
				verifyProviderLiabilityBound: (lease, quote) =>
					setup === "native bound" &&
					lease.providerAccountId === "owned" &&
					quote.liabilityBoundMicros === 20,
				authority: parent,
				quoteLease,
				now: () => NOW,
			});
			const calls: string[] = [];
			const hooks = {
				...real,
				reserve(
					lease: Parameters<typeof real.reserve>[0],
					measurements: Parameters<typeof real.reserve>[1],
				) {
					calls.push(lease.offerId);
					if (!scoped || calls.length > 3 || setup === "broken parent")
						throw new Error("parent unavailable");
					if (setup === "denied first payer" && lease.offerId === "native")
						throw new BudgetAdmissionDeniedError(
							"policy.denied",
							"payer refused",
						);
					return real.reserve(lease, measurements);
				},
				claim(...args: Parameters<typeof real.claim>) {
					if (!scoped)
						throw new Error("unscoped claim reached the shared parent");
					return real.claim(...args);
				},
			};
			const db = join(directory, "ci.sqlite");
			const options: NonNullable<ConstructorParameters<typeof LeaseStore>[2]> =
				{ providers: oracleProviders };
			if (setup !== "no parent") options.sharedBudget = hooks;
			let store = new LeaseStore(db, undefined, options);
			cleanup.push(() => store.close());
			if (setup !== "unconfigured") store.configure(config, 0, NOW);
			const allowed =
				setup === "no offers" ? [] : account.offers.map((offer) => offer.id);
			let original = "";
			function run(command: Command): string {
				if (command === "read hold") {
					const lease = store.get(original);
					return `${lease?.reservedFreeMinutes} free, ${lease?.reservedPaidMicros} paid`;
				}
				if (command === "disable held offer") {
					const next = clone(ConfigurationSchema, config);
					const held = next.accounts[0]?.offers.find((o) => o.id === "native");
					if (!held) throw new Error("missing held offer");
					held.enabled = false;
					store.configure(next, 1, NOW);
					return "";
				}
				if (command === "detach parent") {
					store.close();
					store = new LeaseStore(db, undefined, { providers: oracleProviders });
					return "";
				}
				if (command === "rebuild") {
					store.rebuild();
					return "";
				}
				if (command === "remove account") {
					const next = clone(ConfigurationSchema, config);
					next.accounts = [
						{
							...account,
							id: "different",
							offers: account.offers.map((offer) => ({
								...offer,
								providerAccountId: "other",
							})),
						},
					];
					store.configure(next, 1, NOW);
					return "";
				}
				if (
					command === "enable entitlement" ||
					command === "disable entitlement"
				) {
					const policy = {
						...desired,
						accountId: account.id,
						thresholds: [],
						budgetPolicy: account.budgetPolicy,
						providers: [
							{
								...desired.providers[0],
								id: "native",
								kind: "github",
								connectionRef: "owned",
								runsOn: "ubuntu-24.04",
								enabled: command === "enable entitlement",
							},
						],
					};
					store.putControlRecord(
						`ci-policy:${account.id}`,
						account.id,
						JSON.stringify(policy),
						NOW,
					);
					return "";
				}
				if (
					command === "run" ||
					command === "complete" ||
					command === "cancel"
				) {
					const state =
						command === "run"
							? "running"
							: command === "complete"
								? "completed"
								: "cancelled";
					store.transition(
						original,
						["reserved", "running"],
						(lease) => {
							lease.state = state;
						},
						command === "run"
							? "ci.PipelineStarted"
							: command === "complete"
								? "ci.LeaseSettled"
								: "ci.AdmissionRevoked",
						NOW,
					);
					return "";
				}
				if (
					command === "start" ||
					command === "start at deadline" ||
					command === "native at deadline"
				) {
					const authorized = store.authorizePipelineStart(
						original,
						account,
						pipeline,
						command === "start" ? NOW : instant(60000),
						command === "native at deadline"
							? "native-mutation"
							: "before-open",
					);
					if (authorized === true) return "authorized";
					if (authorized !== false) return "missing decision";
					const state = store.get(original)?.state;
					return state === "reserved"
						? "refused/reserved"
						: (state ?? "absent");
				}
				const request = clone(PipelineSchema, pipeline);
				if (command === "wrong account") request.accountId = "another";
				if (command === "over timeout")
					request.timeoutSeconds = account.maxRuntimeMinutes * 60 + 1;
				if (command === "exact timeout")
					pipeline.timeoutSeconds = request.timeoutSeconds =
						account.maxRuntimeMinutes * 60;
				if (command === "neighbor") request.id = "neighbor";
				if (command === "change input") request.timeoutSeconds++;
				const lease = store.reservePipeline(
					account,
					request,
					allowed,
					command === "reserve at deadline" ? instant(60000) : NOW,
				);
				if (!lease) return "absent";
				if (lease.id === original) return `same/${lease.state}`;
				if (command !== "neighbor") original = lease.id;
				return `${lease.offerId}/${lease.runAttempt}`;
			}
			observe(
				"commands",
				steps.map(([command]) => {
					try {
						return run(command);
					} catch (error) {
						const message =
							error instanceof Error ? error.message : String(error);
						if (message.includes("different input")) return "different input";
						if (message.includes("scope or timeout")) return "invalid scope";
						return message;
					}
				}),
			);
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check: (_h, trace, expected) =>
		differs("commands", admissionLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "a revoked entitlement permits allocation",
			law: admissionLaw,
			history: { enumerated: 7 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: ["", "absent", "", "native/1", "authorized", "", "authorized"],
				})),
		},
	],
});
