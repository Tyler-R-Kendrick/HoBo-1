import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import { ProviderAccountExposureSchema } from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import { type Lease, PipelineResultSchema } from "../src/_generated/ci_pb.js";
import type { PipelineUsageObservation } from "../src/execution.js";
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

const cases = [
	"exact",
	"first command result",
	"at reserved amount",
	"overrun",
	"completed at creation",
	"completed at delivery",
	"before creation",
	"after delivery",
	"foreign command result",
	"conflicting recorded result",
	"wrong native operation",
	"not final",
	"still running",
	"missing stop proof",
	"unverified invoice",
	"lost parent acknowledgement",
	"mismatched parent total",
] as const;
type Reply = (typeof cases)[number];
type History = { reply: Reply; actual: number };
const law = "one final native invoice for the measured execution";
const invoice = "provider:invoice/accepted";
const stop = "provider:stopped/accepted";
const resultId = "build";
const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();
const validReplies = [
	"exact",
	"first command result",
	"at reserved amount",
	"overrun",
	"completed at creation",
	"completed at delivery",
];
const committedReplies = [
	"lost parent acknowledgement",
	"mismatched parent total",
];

function completed(reply: Reply) {
	switch (reply) {
		case "completed at creation":
			return at(0);
		case "completed at delivery":
			return at(2000);
		case "before creation":
			return at(-1);
		case "after delivery":
			return at(2001);
		default:
			return at(1000);
	}
}

oracleProperty({
	id: "pipeline-final-invoice",
	owns: ["src/store.ts#LeaseStore.settlePipelineUsage"],
	law: {
		statement:
			"A final native invoice can close only its own execution, with positive stop and usage evidence and a completion inside the reservation-to-delivery window. Retried delivery preserves one charge and the observed command result.",
		authority:
			"docs/design/shared-budget-policy.md, native operation reconciliation; packages/internal/ci/README.md, pipeline result replay and usage completion times",
		limits:
			"One claimed GitHub pipeline and its two real SQLite journals. Amounts range from zero through overrun. The model varies the provider observation or the parent's acknowledgement.",
	},
	histories: {
		arbitrary: fc.record({
			reply: fc.constantFrom(...cases),
			actual: fc.integer({ min: 0, max: 250 }),
		}),
		runs: 8,
		bases: 1,
		fixedSeeds: [81720],
		states: [...cases],
		constructed: cases.map((reply) => ({
			name: reply,
			enters: [reply],
			build: (h: History) => ({
				...h,
				reply,
				actual:
					reply === "at reserved amount"
						? 200
						: reply === "overrun"
							? 201
							: h.actual,
			}),
		})),
	},
	label: ({ reply, actual }) => `${reply}, final charge ${actual}`,
	model({ reply, actual }) {
		const accepted = validReplies.includes(reply);
		const committed = accepted || committedReplies.includes(reply);
		const snapshot = (local: boolean, parent: boolean, time: string) => ({
			state: local ? "completed" : "running",
			actual: local ? actual : 0,
			minutes: local ? 2 : 0,
			usage: local ? invoice : "",
			completed: local ? time : "",
			settledAt: local ? at(2000) : "",
			provenance: local ? "provider-final" : "",
			result: resultId,
			settledEvents: Number(local),
			overruns: Number(local && actual > 200),
			parent: parent ? "settled" : "held",
			parentActual: parent ? actual : 0,
			parentUsage: parent ? invoice : "",
			parentStop: parent ? stop : "",
			held: parent ? 0 : 200,
			spent: parent ? actual : 0,
			payerSpend: parent ? actual : 0,
		});
		const final = snapshot(true, true, accepted ? completed(reply) : at(1000));
		return {
			refused: !accepted,
			first: snapshot(accepted, committed, completed(reply)),
			retried: final,
			duplicate: final,
		};
	},
	driver({ reply, actual }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { parent, directory, account, config, pipeline } =
				createBudgetStoreFixture(cleanup);
			const hooks = createCiSharedBudgetHooks({
				authority: parent,
				quoteLease,
				now: () => NOW,
				verifyFinalUsage: (lease, proof) =>
					lease.paidMicros === actual &&
					proof.usageEvidenceRef === invoice &&
					proof.sourceStoppedEvidenceRef === stop,
			});
			let first = true;
			const options = {
				sharedBudget: {
					...hooks,
					settle(lease: Lease, evidence: Parameters<typeof hooks.settle>[1]) {
						const receipt = hooks.settle(lease, evidence);
						if (first && reply === "lost parent acknowledgement")
							throw new Error("acknowledgement lost");
						return first && reply === "mismatched parent total"
							? { ...receipt, actualMicros: actual + 1 }
							: receipt;
					},
				},
			};
			const path = join(directory, "ci.sqlite");
			let store = new LeaseStore(path, undefined, {
				providers: oracleProviders,
				...options,
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const lease = store.reservePipeline(account, pipeline, ["native"], NOW);
			if (!lease) throw new Error("missing native reservation");
			const id = lease.id;
			store.transition(
				id,
				["reserved"],
				(row) => {
					row.state = "running";
				},
				"ci.PipelineStarted",
				NOW,
			);
			store.recordPipelineOperation(id, "native-run", NOW);
			const result = create(PipelineResultSchema, {
				id: resultId,
				status: "succeeded",
				backend: "gh-actions",
			});
			if (reply !== "first command result")
				store.recordPipelineResult(id, result, at(500));
			const exact: PipelineUsageObservation = {
				leaseId: id,
				pipelineId: lease.pipelineId,
				pipelineDigest: lease.pipelineDigest,
				provider: lease.provider,
				providerAccountId: lease.providerAccountId,
				externalOperationId: "native-run",
				usageFinal: true,
				stopped: true,
				completedAt: at(1000),
				billedMinutes: 2,
				billedFreeMinutes: 0,
				paidMicros: actual,
				usageEvidenceRef: invoice,
				sourceStoppedEvidenceRef: stop,
				providerAccounts: [
					create(ProviderAccountExposureSchema, {
						providerAccountId: "github:owned",
						liabilityMicros: actual,
					}),
				],
			};
			const observation = {
				...exact,
				completedAt: completed(reply),
				externalOperationId:
					reply === "wrong native operation"
						? "other-run"
						: exact.externalOperationId,
				usageFinal: reply !== "not final",
				stopped: reply !== "still running",
				sourceStoppedEvidenceRef: reply === "missing stop proof" ? "" : stop,
				usageEvidenceRef:
					reply === "unverified invoice" ? "unverified" : invoice,
			};
			const snapshot = () => {
				const row = store.get(id);
				const receipt = parent.lookup(ciReservationId(lease));
				const ledger = parent.read(at(2000));
				const events = store.events().filter((event) => event.leaseId === id);
				return {
					state: row?.state,
					actual: row?.paidMicros,
					minutes: row?.billedMinutes,
					usage: row?.usageEvidenceRef,
					completed: row?.usageCompletedAt,
					settledAt: row?.settledAt,
					provenance: row?.usageProvenance,
					result: row?.result?.id,
					settledEvents: events.filter(
						(event) => event.type === "ci.HostSettled",
					).length,
					overruns: events.filter((event) => event.type === "ci.BudgetOverrun")
						.length,
					parent: receipt?.status,
					parentActual: receipt?.actualMicros,
					parentUsage: receipt?.usageEvidenceRef,
					parentStop: receipt?.sourceStoppedEvidenceRef,
					held: ledger.reservedMicros,
					spent: ledger.spentMicros,
					payerSpend: ledger.providerAccounts.find(
						(p) => p.providerAccountId === "github:owned",
					)?.spentMicros,
				};
			};
			let refused = false;
			try {
				store.settlePipelineUsage(
					id,
					observation,
					at(2000),
					reply === "foreign command result"
						? { ...result, id: "foreign" }
						: reply === "conflicting recorded result"
							? { ...result, status: "failed" }
							: result,
				);
			} catch {
				refused = true;
			}
			const initial = snapshot();
			first = false;
			store.close();
			store = new LeaseStore(path, undefined, {
				providers: oracleProviders,
				...options,
			});
			store.settlePipelineUsage(
				id,
				validReplies.includes(reply) ? observation : exact,
				at(2000),
			);
			const retried = snapshot();
			store.rebuild();
			store.settlePipelineUsage(
				id,
				validReplies.includes(reply) ? observation : exact,
				at(3000),
			);
			observe("invoices", {
				refused,
				first: initial,
				retried,
				duplicate: snapshot(),
			});
		} catch (cause) {
			observe("invoices", {
				error: cause instanceof Error ? cause.message : String(cause),
			});
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	reached: ({ reply }) => [reply],
	check: (_h, trace, expected) =>
		differs("invoices", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "settle a completion outside its observation window",
			law,
			history: { constructed: "after delivery" },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { ...Object(t.value), refused: false },
				})),
		},
	],
});

const identityFields = [
	"leaseId",
	"pipelineId",
	"pipelineDigest",
	"provider",
	"providerAccountId",
	"externalOperationId",
] as const;
type InvoiceEdit = Readonly<Partial<PipelineUsageObservation>>;
type Initial =
	| "running"
	| "unbound"
	| "cancelled"
	| "estimated"
	| "absent"
	| "broker unavailable";
type Decision =
	| "settled"
	| "refused"
	| "absent"
	| "missing authority"
	| "unexpected error";
function invoiceCase(
	name: string,
	edit: InvoiceEdit = {},
	expected: Decision = "refused",
	initial: Initial = "running",
) {
	return { name, edit, expected, initial };
}
const invoiceCases = [
	invoiceCase("one credit and one paid minute", {}, "settled"),
	invoiceCase(
		"a fully credited minute",
		{ billedMinutes: 1, billedFreeMinutes: 1, paidMicros: 0 },
		"settled",
	),
	invoiceCase(
		"zero reported usage",
		{ billedMinutes: 0, billedFreeMinutes: 0, paidMicros: 0 },
		"settled",
	),
	invoiceCase(
		"a final observation replaces a local estimate",
		{},
		"settled",
		"estimated",
	),
	invoiceCase("no such reservation", {}, "absent", "absent"),
	invoiceCase("cancellation is terminal", {}, "absent", "cancelled"),
	invoiceCase(
		"no native operation bound",
		{ externalOperationId: "" },
		"refused",
		"unbound",
	),
	invoiceCase(
		"funded reservation loses its authority",
		{},
		"missing authority",
		"broker unavailable",
	),
	...identityFields.map((field) =>
		invoiceCase(`foreign ${field}`, { [field]: "different" }),
	),
	invoiceCase("missing bill reference", { usageEvidenceRef: "" }),
	invoiceCase("omitted bill reference"),
	invoiceCase("omitted stop reference"),
	invoiceCase("blank bill reference", { usageEvidenceRef: " " }),
	invoiceCase("missing stop reference", { sourceStoppedEvidenceRef: "" }),
	invoiceCase("blank stop reference", { sourceStoppedEvidenceRef: "\t" }),
	invoiceCase("more credits than billed minutes", {
		billedMinutes: 0,
		billedFreeMinutes: 1,
	}),
	invoiceCase("more credits than held", {
		billedMinutes: 3,
		billedFreeMinutes: 2,
	}),
	...(["billedMinutes", "billedFreeMinutes", "paidMicros"] as const).flatMap(
		(field) =>
			[-1, 0.5, Number.MAX_SAFE_INTEGER + 1].map((n) =>
				invoiceCase(`${field} is ${n}`, { [field]: n }),
			),
	),
];

const localLaw =
	"a final invoice binds non-negative integer usage and actual evidence to one native operation";
oracleProperty({
	id: "pipeline-invoice-identity-and-credits",
	owns: ["src/store.ts#LeaseStore.settlePipelineUsage"],
	law: {
		statement:
			"The operation, provider, payer and pipeline must match the running reservation. Final minutes and micros are safe non-negative integers, and billed credits cannot exceed the held credits or total minutes. Missing, cancelled or already finalized work cannot be settled again.",
		authority:
			"packages/internal/ci/src/execution.ts, PipelineUsageObservation; packages/internal/ci/README.md, native usage and durable result replay",
		limits:
			"One native GitHub operation and one minute of local entitlement, or a shared-budget lease reopened without its parent.",
	},
	histories: invoiceCases,
	label: ({ name }) => name,
	model: ({ edit, expected }) => ({
		decision: expected,
		credits: expected === "settled" ? (edit.billedFreeMinutes ?? 1) : 0,
		cost: expected === "settled" ? (edit.paidMicros ?? 10) : 0,
		events: Number(expected === "settled"),
		duplicate: "absent",
	}),
	driver({ name, edit, initial }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { account, parent, config, pipeline, directory } =
				createBudgetStoreFixture(cleanup);
			const shared = initial === "broker unavailable";
			const offer = account.offers[0];
			if (!offer) throw new Error("missing provider");
			if (!shared) account.budgetPolicy = undefined;
			offer.freeMinutes = shared ? 0 : 1;
			offer.priceMicrosPerMinute = 10;
			const path = join(directory, "ci.sqlite");
			const options: NonNullable<ConstructorParameters<typeof LeaseStore>[2]> =
				{ providers: oracleProviders };
			if (shared)
				options.sharedBudget = createCiSharedBudgetHooks({
					authority: parent,
					quoteLease,
					now: () => NOW,
				});
			let store = new LeaseStore(path, undefined, options);
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const lease = store.reservePipeline(account, pipeline, ["native"], NOW);
			if (!lease) throw new Error("expected a reservation");
			store.transition(
				lease.id,
				["reserved"],
				(row) => {
					row.state = "running";
				},
				"ci.PipelineStarted",
				NOW,
			);
			if (initial !== "unbound")
				store.recordPipelineOperation(lease.id, "native:run", NOW);
			if (initial === "cancelled")
				store.transition(
					lease.id,
					["running"],
					(row) => {
						row.state = "cancelled";
					},
					"ci.AdmissionRevoked",
					NOW,
				);
			if (initial === "estimated") store.settle(lease.id, 0, 1, at(500));
			if (shared) {
				store.close();
				store = new LeaseStore(path, undefined, { providers: oracleProviders });
			}
			const before = store.events().length;
			const observation: PipelineUsageObservation = {
				leaseId: lease.id,
				pipelineId: lease.pipelineId,
				pipelineDigest: lease.pipelineDigest,
				provider: lease.provider,
				providerAccountId: lease.providerAccountId,
				externalOperationId: "native:run",
				usageFinal: true,
				stopped: true,
				completedAt: at(1000),
				billedMinutes: 2,
				billedFreeMinutes: shared ? 0 : 1,
				paidMicros: 10,
				usageEvidenceRef: invoice,
				sourceStoppedEvidenceRef: stop,
				...edit,
			};
			if (name === "omitted bill reference")
				Reflect.deleteProperty(observation, "usageEvidenceRef");
			if (name === "omitted stop reference")
				Reflect.deleteProperty(observation, "sourceStoppedEvidenceRef");
			const settle = (): Decision => {
				try {
					return store.settlePipelineUsage(
						initial === "absent" ? "absent" : lease.id,
						observation,
						at(2000),
					)
						? "settled"
						: "absent";
				} catch (error) {
					if (
						error instanceof Error &&
						error.message === "shared CI budget authority unavailable"
					)
						return "missing authority";
					if (
						error instanceof Error &&
						error.message ===
							"native pipeline usage proof does not match the durable execution"
					)
						return "refused";
					return "unexpected error";
				}
			};
			const decision = settle();
			store.rebuild();
			const saved = store.get(lease.id);
			const events = store
				.events()
				.slice(before)
				.filter((e) => e.type === "ci.HostSettled");
			observe("settlement", {
				decision,
				credits: saved?.billedFreeMinutes,
				cost: saved?.paidMicros,
				events: events.length,
				duplicate: decision === "settled" ? settle() : "absent",
			});
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check: (_, trace, expected) =>
		differs("settlement", localLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "lose the confirmed free minute",
			law: localLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((e) => ({ ...e, value: { ...Object(e.value), credits: 0 } })),
		},
	],
});
