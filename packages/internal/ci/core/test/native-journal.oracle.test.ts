import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clone, create, equals } from "@bufbuild/protobuf";
import { ProviderAccountExposureSchema } from "@hobo/economics-broker";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import {
	AccountSchema,
	ConnectionSchema,
	JobSchema,
	type Lease,
	LeaseSchema,
	PipelineResultSchema,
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

const at = "2026-10-30T12:00:04Z";
const later = "2026-10-30T12:00:06Z";
const until = "2026-10-30T15:00:00Z";
const journalLaw =
	"a native operation and result belong to one started attempt";
const phases = [
	"missing lease",
	"workflow",
	"reserved",
	"running",
	"uncertain",
	"cancelled",
	"completed",
] as const;
const operations = [
	"first binding",
	"same binding",
	"conflicting binding",
	"empty ID",
	"whitespace ID",
	"501 ASCII characters",
	"500 ASCII characters",
	"non-ASCII ID",
] as const;
const results = [
	"first result",
	"same result",
	"conflicting status",
	"conflicting artifact",
	"foreign pipeline",
] as const;
type Output = (typeof results)[number];
const histories = phases.flatMap((phase) =>
	[...operations, ...results].map((action) => ({ phase, action })),
);
const job = create(JobSchema, {
	id: 1,
	runId: 2,
	runAttempt: 1,
	repository: "acme/repo",
	repositoryId: 1,
	installationId: 1,
});
const pipeline = create(PipelineSchema, {
	id: "test",
	accountId: "ci",
	timeoutSeconds: 30,
	steps: [{ id: "build", argv: ["true"] }],
});
function fundedAccount() {
	return create(AccountSchema, {
		id: "ci",
		budgetMicros: 100,
		maxRuntimeMinutes: 1,
		startupMinutes: 1,
		offers: [
			{
				id: "gh",
				provider: "github",
				providerAccountId: "funded",
				backend: "gh-actions",
				runsOn: "ubuntu-24.04",
				enabled: true,
				bridgeAcknowledged: true,
				concurrency: 5,
				budgetMicros: 100,
				priceMicrosPerMinute: 10,
				observedAt: NOW,
				validUntil: until,
				sourceUrl: "https://example.test/prices",
			},
		],
	});
}
const firstResult = create(PipelineResultSchema, {
	id: "test",
	backend: "gh-actions",
	status: "succeeded",
	artifacts: [{ path: "out/output.txt", sha256: "a".repeat(64) }],
});
function resultFor(action: Output) {
	const r = clone(PipelineResultSchema, firstResult);
	if (action === "conflicting status") r.status = "failed";
	if (action === "conflicting artifact") {
		const artifact = r.artifacts[0];
		if (!artifact) throw new Error("missing logged artifact");
		artifact.path = "other/output.txt";
	}
	if (action === "foreign pipeline") r.id = "other";
	return r;
}
function nativeId(action: string) {
	switch (action) {
		case "empty ID":
			return "";
		case "whitespace ID":
			return "team job";
		case "501 ASCII characters":
			return "x".repeat(501);
		case "500 ASCII characters":
			return "x".repeat(500);
		case "non-ASCII ID":
			return "job-é";
		case "conflicting binding":
			return "run-98";
		default:
			return "run-5";
	}
}
const isOutput = (action: string): action is Output =>
	results.some((output) => output === action);
function setPhase(store: LeaseStore, lease: Lease, phase: string) {
	if (
		phase === "running" ||
		phase === "uncertain" ||
		phase === "cancelled" ||
		phase === "completed"
	)
		store.transition(
			lease.id,
			["reserved"],
			(entry) => {
				entry.state = phase === "completed" ? "running" : phase;
			},
			"ci.PipelineUpdated",
			NOW,
		);
}
oracleProperty({
	id: "native-pipeline-journal",
	owns: [
		"src/store.ts#LeaseStore.recordPipelineOperation",
		"src/store.ts#LeaseStore.recordPipelineResult",
		"src/store.ts#nativeCommandResult",
	],
	law: {
		statement:
			"Only started native work may acquire an operation identity or publish its command outcome. Each binding is written once; exact repetitions preserve the journal and a conflicting operation, artifact or outcome cannot replace it. Workflow reservations and unrelated pipeline IDs cannot supply native evidence.",
		authority:
			"packages/internal/ci/README.md, durable pipeline input, result replay and HOBO_CI freight source; docs/design/shared-budget-policy.md, Native recovery and admission",
		limits:
			"Native and workflow leases, seven phases, IDs at the wire limits and durable result contents. A completed history repeats the record only after its original publication and settlement.",
	},
	histories,
	label: ({ phase, action }) => `${phase}, ${action}`,
	model({ phase, action }) {
		const output = isOutput(action);
		const started =
			phase === "running" || phase === "uncertain" || phase === "completed";
		const prior =
			started &&
			(action === "same binding" ||
				action === "conflicting binding" ||
				action === "same result" ||
				action === "conflicting status" ||
				action === "conflicting artifact");
		const valid = output
			? action === "first result" || action === "same result"
			: ["first binding", "same binding", "500 ASCII characters"].includes(
					action,
				);
		const accepted = started && valid && (phase !== "completed" || prior);
		return {
			accepted,
			typedRefusal: true,
			operations: !output && (prior || accepted) ? 1 : 0,
			results: output && (prior || accepted) ? 1 : 0,
			identity:
				!output && (prior || accepted)
					? prior
						? "run-5"
						: nativeId(action)
					: "",
			published: output && (prior || accepted),
			holdsIntact: true,
		};
	},
	driver({ phase, action }, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const account = fundedAccount();
			const lease =
				phase === "workflow"
					? store.reserve(account, job, NOW)
					: store.reservePipeline(account, pipeline, ["gh"], NOW);
			if (!lease) throw new Error("missing reservation");
			setPhase(store, lease, phase === "workflow" ? "running" : phase);
			const canSeed =
				phase === "running" || phase === "uncertain" || phase === "completed";
			if (
				canSeed &&
				(action === "same binding" || action === "conflicting binding")
			)
				store.recordPipelineOperation(lease.id, "run-5", NOW);
			if (
				canSeed &&
				(action === "same result" ||
					action === "conflicting status" ||
					action === "conflicting artifact")
			)
				store.recordPipelineResult(lease.id, firstResult, NOW);
			if (phase === "completed") store.settle(lease.id, 0, 1, at);
			const prior = store.get(lease.id);
			if (!prior) throw new Error("lost original lease");
			store.rebuild();
			const id = phase === "missing lease" ? "unknown" : lease.id;
			let accepted = true;
			let typedRefusal = true;
			try {
				if (isOutput(action))
					store.recordPipelineResult(id, resultFor(action), later);
				else store.recordPipelineOperation(id, nativeId(action), later);
			} catch (error) {
				accepted = false;
				typedRefusal = error instanceof Error && !(error instanceof TypeError);
			}
			store.rebuild();
			const after = store.get(lease.id);
			const events = store.events();
			observe("journal", {
				accepted,
				typedRefusal,
				operations: events.filter((e) => e.type === "ci.NativeExecutionBound")
					.length,
				results: events.filter((e) => e.type === "ci.PipelineResultObserved")
					.length,
				identity: after?.externalOperationId,
				published:
					!!after?.result &&
					equals(PipelineResultSchema, after.result, firstResult),
				holdsIntact:
					after?.state === prior.state &&
					after?.reservedPaidMicros === prior.reservedPaidMicros &&
					after.paidMicros === prior.paidMicros,
			});
		} finally {
			store.close();
		}
	},
	check(_, trace, expected) {
		return differs("journal", journalLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "publishes a result ahead of launch",
			law: journalLaw,
			history: { enumerated: 34 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), accepted: true, results: 1 },
				})),
		},
	],
});

const recoverLaw =
	"recovery retains the independently funded liability without starting native work";
const recoverPhases = [
	"reserved",
	"dispatching",
	"claiming",
	"running",
	"uncertain",
	"cancelled",
	"completed",
] as const;
oracleProperty({
	id: "native-journal-recovery",
	owns: ["src/store.ts#LeaseStore.recover"],
	law: {
		statement:
			"Recovery cancels an untouched native reservation, retains an interrupted native attempt as uncertain, and marks an ambiguous GitHub dispatch or claim uncertain. Repeated restarts do not change an already recovered lease or release its parent hold.",
		authority:
			"packages/internal/ci/README.md, durable pipeline recovery; docs/design/shared-budget-policy.md, Admission and execution",
		limits:
			"One real SQLite parent hold, one workflow or pipeline. States before restart include live execution, uncertainty, cancellation and terminal paid usage.",
	},
	histories: (["workflow", "pipeline"] as const).flatMap((kind) =>
		recoverPhases.map((phase) => ({ kind, phase })),
	),
	label: ({ kind, phase }) => `${kind}, ${phase}`,
	model({ kind, phase }) {
		const interrupted =
			phase === "dispatching" ||
			phase === "claiming" ||
			(phase === "running" && kind === "pipeline");
		const cancelled = phase === "reserved" && kind === "pipeline";
		return {
			state: interrupted ? "uncertain" : cancelled ? "cancelled" : phase,
			changed: Number(interrupted || cancelled),
			parent:
				phase === "uncertain" || interrupted
					? "uncertain"
					: phase === "completed"
						? "settled"
						: "held",
			bound: 200,
			once: true,
		};
	},
	driver({ kind, phase }, observe) {
		const cleanup: (() => void)[] = [];
		try {
			const { parent, account, config, pipeline, directory } =
				createBudgetStoreFixture(cleanup);
			config.connections = [
				create(ConnectionSchema, {
					accountId: account.id,
					repository: job.repository,
					repositoryId: job.repositoryId,
					installationId: job.installationId,
					runnerGroupId: 1,
					bridgeWorkflow: "host.yml",
					bridgeSha: "a".repeat(40),
					bridgeRef: "main",
					dispatcherActorId: 1,
					allowedEvents: ["push"],
					allowedRefs: ["refs/heads/main"],
					trustedRepositoryAcknowledged: true,
				}),
			];
			const hooks = createCiSharedBudgetHooks({
				authority: parent,
				quoteLease,
				now: () => NOW,
				verifyFinalUsage: () => true,
			});
			const store = new LeaseStore(join(directory, "ci.sqlite"), undefined, {
				providers: oracleProviders,
				sharedBudget: hooks,
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const lease =
				kind === "workflow"
					? store.reserve(account, job, NOW)
					: store.reservePipeline(account, pipeline, ["native"], NOW);
			if (!lease) throw new Error("missing parent hold");
			if (phase !== "reserved")
				store.transition(
					lease.id,
					["reserved"],
					(row) => {
						row.state = phase === "completed" ? "running" : phase;
					},
					"ci.Progress",
					NOW,
				);
			if (phase === "completed")
				store.settle(lease.id, 3, 1, NOW, undefined, NOW, undefined, {
					usageEvidenceRef: "invoice",
					sourceStoppedEvidenceRef: "stop",
					providerAccounts: [
						create(ProviderAccountExposureSchema, {
							providerAccountId: "github:owned",
							liabilityMicros: 100,
						}),
					],
				});
			const cursor = store.events().length;
			store.recover(at);
			const first = store.get(lease.id);
			const receipt = parent.lookup(ciReservationId(lease));
			const count = store.events().length;
			store.rebuild();
			store.recover(later);
			const second = store.get(lease.id);
			const again = parent.lookup(ciReservationId(lease));
			observe("recovery", {
				state: second?.state,
				changed: count - cursor,
				parent: again?.status,
				bound: again?.reservedMicros,
				once:
					!!first &&
					!!second &&
					equals(LeaseSchema, first, second) &&
					count === store.events().length &&
					JSON.stringify(again) === JSON.stringify(receipt),
			});
		} catch (error) {
			observe(
				"recovery",
				error instanceof Error ? error.message : String(error),
			);
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	},
	check(_, trace, expected) {
		return differs("recovery", recoverLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "releases a reserved provider hold on restart",
			law: recoverLaw,
			history: { enumerated: 7 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), parent: "released" },
				})),
		},
	],
});

oracleProperty({
	id: "native-journal-resolves-uncertain-command",
	owns: [
		"src/store.ts#nativeCommandResult",
		"src/store.ts#LeaseStore.recordPipelineResult",
	],
	law: {
		statement:
			"A terminal command observation can resolve an uncertain result exactly once. Republishing the same result cannot generate another freight or charge event.",
		authority:
			"packages/internal/ci/README.md, durable native execution and freight event contract",
		limits:
			"A real native lease receives an ambiguous command indication followed by a success or failure with the same logical execution ID.",
	},
	histories: ["succeeded", "failed"] as const,
	model: (status) => ({ status, events: 2, unchanged: true }),
	driver(status, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const account = fundedAccount();
			const lease = store.reservePipeline(account, pipeline, ["gh"], NOW);
			if (!lease) throw new Error("missing hold");
			setPhase(store, lease, "running");
			store.recordPipelineResult(
				lease.id,
				{ ...firstResult, status: "uncertain" },
				NOW,
			);
			const final = { ...firstResult, status };
			try {
				store.recordPipelineResult(lease.id, final, at);
			} catch (error) {
				observe("outcome", String(error));
				return;
			}
			store.rebuild();
			store.recordPipelineResult(
				lease.id,
				clone(PipelineResultSchema, final),
				later,
			);
			const row = store.get(lease.id);
			observe("outcome", {
				status: row?.result?.status,
				events: store
					.events()
					.filter((e) => e.type === "ci.PipelineResultObserved").length,
				unchanged:
					row?.reservedPaidMicros === lease.reservedPaidMicros &&
					row?.paidMicros === 0,
			});
		} finally {
			store.close();
		}
	},
	check(_, trace, expected) {
		return differs("outcome", journalLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "retains a provisional failure",
			law: journalLaw,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), status: "uncertain" },
				})),
		},
	],
});

const followups = [
	"same command progress",
	"different progress result",
	"erase result",
	"repeat estimated settlement",
	"conflicting estimated settlement",
] as const;
oracleProperty({
	id: "native-journal-result-handoff",
	owns: [
		"src/store.ts#nativeCommandResult",
		"src/store.ts#LeaseStore.transition",
		"src/store.ts#LeaseStore.settle",
	],
	law: {
		statement:
			"A later leased progress or estimated usage event preserves the final native result. The store rejects a conflicting callback, deletion, or host-metered settlement with its immutable-result error and preserves the recorded command, charge and journal across replay.",
		authority:
			"packages/internal/ci/README.md, completed command results and replay; docs/design/shared-budget-policy.md, Admission and execution",
		limits:
			"The local fallback used by the native scheduler for providers without a final-usage observer, plus ordinary progress callbacks after the command has completed.",
	},
	histories: followups,
	model(action) {
		const settled = action === "repeat estimated settlement";
		const accepted = settled || action === "same command progress";
		return {
			accepted,
			refusal: accepted
				? null
				: { name: "Error", message: "native pipeline result is immutable" },
			journalUnchanged: !accepted,
			result: true,
			paid: settled ? 10 : 0,
			state: settled ? "completed" : "running",
			events: Number(accepted),
		};
	},
	driver(action, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const account = fundedAccount();
			const lease = store.reservePipeline(account, pipeline, ["gh"], NOW);
			if (!lease) throw new Error("missing reservation");
			setPhase(store, lease, "running");
			store.recordPipelineResult(lease.id, firstResult, at);
			const journal = store.events();
			const cursor = journal.length;
			let accepted = false;
			let refusal: { name: string; message: string } | null = null;
			try {
				if (action.endsWith("settlement")) {
					accepted = !!store.settle(
						lease.id,
						0,
						1,
						later,
						undefined,
						later,
						action === "repeat estimated settlement"
							? clone(PipelineResultSchema, firstResult)
							: { ...firstResult, status: "failed" },
					);
				} else {
					accepted = !!store.transition(
						lease.id,
						["running"],
						(entry) => {
							if (action === "erase result") delete entry.result;
							else if (action === "same command progress")
								entry.result = clone(PipelineResultSchema, firstResult);
							else entry.result = { ...firstResult, status: "failed" };
						},
						"ci.PipelineUpdated",
						later,
					);
				}
			} catch (error) {
				refusal =
					error instanceof Error
						? { name: error.name, message: error.message }
						: { name: "non-Error", message: String(error) };
			}
			const immediatelyUnchanged = isDeepStrictEqual(store.events(), journal);
			store.rebuild();
			const row = store.get(lease.id);
			observe("command", {
				accepted,
				refusal,
				journalUnchanged:
					immediatelyUnchanged && isDeepStrictEqual(store.events(), journal),
				result:
					!!row?.result &&
					equals(PipelineResultSchema, row.result, firstResult),
				paid: row?.paidMicros,
				state: row?.state,
				events: store.events().length - cursor,
			});
		} finally {
			store.close();
		}
	},
	check(_, trace, expected) {
		return differs("command", journalLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "charged a replacement result",
			law: journalLaw,
			history: { enumerated: 4 },
			corrupt: (trace) =>
				trace.map((e) => ({
					...e,
					value: { ...Object(e.value), accepted: true, paid: 10 },
				})),
		},
	],
});
