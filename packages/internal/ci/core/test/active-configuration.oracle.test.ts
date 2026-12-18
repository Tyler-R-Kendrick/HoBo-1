import { clone, create, toJsonString } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import fixture from "../data-models/fixtures/valid/configuration.json" with {
	type: "json",
};
import {
	AccountSchema,
	type Configuration,
	ConfigurationSchema,
	ConnectionSchema,
	JobSchema,
	LeaseSchema,
	OfferSchema,
	PipelineSchema,
} from "../src/_generated/ci_pb.js";
import { LeaseStore } from "../src/store.js";

const now = "2026-10-27T12:00:00Z";
const later = "2026-10-27T12:01:00Z";
const law = "configuration preserves live financial and execution bindings";

function configuration() {
	const config = create(ConfigurationSchema, fixture);
	const account = config.accounts[0],
		connection = config.connections[0];
	const offer = account?.offers[0];
	if (!account || !connection || !offer)
		throw new Error("missing example configuration");
	account.budgetMicros = 1000;
	account.maxRuntimeMinutes = account.startupMinutes = 1;
	Object.assign(offer, {
		enabled: true,
		bridgeAcknowledged: true,
		observedAt: now,
		validUntil: "2026-10-28T12:00:00Z",
		budgetMicros: 1000,
		priceMicrosPerMinute: 1,
	});
	const spare = clone(OfferSchema, offer);
	Object.assign(spare, {
		enabled: false,
		id: "spare",
		providerAccountId: "spare",
	});
	account.offers.unshift(spare);
	const neighbor = clone(AccountSchema, account);
	neighbor.id = "neighbor";
	neighbor.offers = [{ ...offer, providerAccountId: "neighbor" }];
	config.accounts.unshift(neighbor);
	const other = clone(ConnectionSchema, connection);
	Object.assign(other, {
		repositoryId: 2,
		accountId: neighbor.id,
		runnerGroupId: 9,
		repository: "other/project",
	});
	config.connections.unshift(other);
	connection.allowedRefs.push("refs/heads/release");
	return { config, account, connection, offer, neighbor, other };
}

type Working = ReturnType<typeof configuration>;
type Lock = "provider" | "workflow" | "none";
function edit(name: string, lock: Lock, change: (c: Working) => void) {
	return { name, lock, change };
}

const edits = [
	edit("remove account", "provider", ({ config, account }) => {
		config.accounts = config.accounts.filter((a) => a.id !== account.id);
		config.connections = config.connections.filter(
			(c) => c.accountId !== account.id,
		);
	}),
	edit("remove held offer", "provider", ({ account, offer }) => {
		account.offers = account.offers.filter((o) => o.id !== offer.id);
	}),
	edit("replace provider", "provider", ({ offer }) => {
		offer.provider = "depot";
	}),
	edit("replace payer", "provider", ({ offer }) => {
		offer.providerAccountId = "replacement";
	}),
	edit("replace runner label", "provider", ({ offer }) => {
		offer.runsOn = "ubuntu-22.04";
	}),
	edit("remove binding", "workflow", ({ config, connection }) => {
		config.connections = config.connections.filter(
			(c) => c.repositoryId !== connection.repositoryId,
		);
	}),
	edit("reassign repository", "workflow", ({ connection, neighbor }) => {
		connection.accountId = neighbor.id;
	}),
	edit("change repository id", "workflow", ({ connection }) => {
		connection.repositoryId = 3;
	}),
	edit("change repository name", "workflow", ({ connection }) => {
		connection.repository = "example/elsewhere";
	}),
	edit("move installation", "workflow", ({ connection }) => {
		connection.installationId++;
	}),
	edit("replace bridge workflow", "workflow", ({ connection }) => {
		connection.bridgeWorkflow = "other.yml";
	}),
	edit("replace bridge commit", "workflow", ({ connection }) => {
		connection.bridgeSha = "a".repeat(40);
	}),
	edit("replace bridge ref", "workflow", ({ connection }) => {
		connection.bridgeRef = "protected";
	}),
	edit("move runner group", "workflow", ({ connection }) => {
		connection.runnerGroupId++;
	}),
	edit("change dispatcher", "workflow", ({ connection }) => {
		connection.dispatcherActorId++;
	}),
	edit("change public acknowledgement", "workflow", ({ connection }) => {
		connection.publicRepositoryAcknowledged = true;
	}),
	edit("enable all pull requests", "workflow", ({ connection }) => {
		connection.allowAllPullRequests = true;
	}),
	edit("add trusted event", "workflow", ({ connection }) => {
		connection.allowedEvents.push("pull_request");
	}),
	edit("add trusted ref", "workflow", ({ connection }) => {
		connection.allowedRefs.push("refs/heads/work");
	}),
	edit("switch to isolated execution", "workflow", ({ connection }) => {
		Object.assign(connection, {
			isolatedOnly: true,
			acceptAllMatchingRepositoryJobs: true,
			publicRepositoryAcknowledged: true,
			allowedEvents: [],
			allowedRefs: [],
			bridgeWorkflow: "",
			bridgeSha: "",
			bridgeRef: "",
			dispatcherActorId: 0,
		});
	}),
	edit("narrow trusted events", "none", ({ connection }) => {
		connection.allowedEvents = ["push"];
	}),
	edit("narrow trusted refs", "none", ({ connection }) => {
		connection.allowedRefs = ["refs/heads/main"];
	}),
	edit("change repository capitalization", "none", ({ connection }) => {
		connection.repository = connection.repository.toUpperCase();
	}),
	edit("disable offer for future work", "none", ({ offer }) => {
		offer.enabled = false;
	}),
	edit("remove unused offer", "none", ({ account, offer }) => {
		account.offers = [offer];
	}),
	edit("edit another repository", "none", ({ other }) => {
		other.runnerGroupId++;
	}),
	edit("raise account budget", "none", ({ account }) => {
		account.budgetMicros++;
	}),
];

const phases = [
	"reserved workflow",
	"settled workflow",
	"reserved pipeline",
] as const;
const histories = edits.flatMap(({ name, lock }) =>
	phases.map((phase) => ({ name, lock, phase, initial: false })),
);
for (const name of [
	"replace runner label",
	"raise account budget",
	"replace payer",
	"change repository capitalization",
	"remove held offer",
]) {
	const item = edits.find((e) => e.name === name);
	if (item)
		histories.push({
			name,
			lock: item.lock,
			phase: "reserved workflow",
			initial: true,
		});
}
const canonical = (config: Configuration) =>
	toJsonString(ConfigurationSchema, config);
oracleProperty({
	id: "active-lease-configuration",
	owns: ["src/store.ts#LeaseStore.configure"],
	law: {
		statement:
			"A configuration edit preserves each live lease's payer and execution binding. Workflow holds also retain their repository trust boundary. Independent edits, narrower admission and changes after settlement remain possible.",
		authority:
			"packages/internal/ci/README.md, Persistent platform policy and Apply routing and budgets",
		limits:
			"One workflow or native pipeline hold on a GitHub offer, a second account and repository, and a disabled spare offer. Each edit is a valid new configuration on its own.",
	},
	histories,
	label: ({ name, phase, initial }) =>
		`${name}, ${phase}, ${initial ? "first policy" : "revision"}`,
	model({ lock, phase, initial }) {
		const allowed =
			phase === "settled workflow" ||
			lock === "none" ||
			(lock === "workflow" && phase === "reserved pipeline");
		const revision = Number(!initial) + Number(allowed);
		return {
			allowed,
			revision,
			durable: true,
			unchangedHold: true,
			history: revision,
		};
	},
	driver({ name, phase, initial }, observe) {
		const store = new LeaseStore(":memory:", undefined, {
			providers: oracleProviders,
		});
		try {
			const c = configuration();
			const before = initial ? null : canonical(c.config);
			if (!initial) store.configure(c.config, 0, now);
			const job = create(JobSchema, {
				id: 80,
				runId: 90,
				runAttempt: 1,
				installationId: c.connection.installationId,
				repositoryId: c.connection.repositoryId,
				repository: c.connection.repository,
				action: "queued",
			});
			const pipeline = create(PipelineSchema, {
				id: "build",
				accountId: c.account.id,
				timeoutSeconds: 30,
				steps: [{ id: "check", argv: ["true"] }],
			});
			const held =
				phase === "reserved pipeline"
					? store.reservePipeline(c.account, pipeline, [c.offer.id], now)
					: store.reserve(c.account, job, now);
			if (!held) throw new Error("failed to establish funded hold");
			if (phase === "settled workflow") store.settle(held.id, 90, 0, now);
			const originalLabel = c.offer.runsOn;
			const prior = store.get(held.id);
			if (!prior) throw new Error("missing lease");
			const item = edits.find((e) => e.name === name);
			if (!item) throw new Error("unknown edit");
			item.change(c);
			let allowed = false;
			try {
				store.configure(c.config, Number(!initial), later);
				allowed = true;
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!error.message.startsWith("active lease prevents")
				)
					throw error;
			}
			const expectedBody = allowed ? canonical(c.config) : before;
			const persisted = () => {
				const config = store.configuration()?.configuration;
				return (config ? canonical(config) : null) === expectedBody;
			};
			const durableBefore = persisted();
			store.rebuild();
			const restored = store.get(held.id);
			observe("revision", {
				allowed,
				revision: store.configuration()?.revision ?? 0,
				durable: durableBefore && persisted(),
				unchangedHold:
					!!restored &&
					restored.runsOn === originalLabel &&
					toJsonString(LeaseSchema, prior) ===
						toJsonString(LeaseSchema, restored),
				history: store
					.events()
					.filter((e) => e.type === "ci.ConfigurationChanged").length,
			});
		} catch (e) {
			observe("revision", e instanceof Error ? e.message : String(e));
		} finally {
			store.close();
		}
	},
	check(_h, trace, expected) {
		return differs("revision", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "rebinds the payer of a live offer",
			law,
			history: { enumerated: 9 },
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { ...Object(t.value), allowed: true },
				})),
		},
	],
});
