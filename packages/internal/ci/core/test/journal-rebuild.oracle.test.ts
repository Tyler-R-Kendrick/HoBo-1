import { DatabaseSync } from "node:sqlite";
import { create, toJsonString } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import fixture from "../data-models/fixtures/valid/configuration.json" with {
	type: "json",
};
import {
	CiEventSchema,
	ConfigurationSchema,
	ControlRecordSchema,
	JobSchema,
	SandboxPricingSchema,
} from "../src/_generated/ci_pb.js";
import { LeaseStore } from "../src/store.js";

const at = "2026-11-01T12:00:00Z";
const oldExpiry = "2026-11-01T13:00:00Z";
const expiry = "2026-11-01T14:00:00Z";
const law = "journal replay replaces stale CI projections atomically";
const job = (id: number) =>
	create(JobSchema, {
		id,
		runId: 10 + id,
		runAttempt: 1,
		repositoryId: 1,
		installationId: 1,
		repository: "example/repository",
		action: "queued",
	});

oracleProperty({
	id: "ci-journal-rebuild",
	owns: ["src/store.ts#LeaseStore.rebuild", "src/store.ts#LeaseStore.observe"],
	law: {
		statement:
			"A complete journal restores the current funding revision, price expiry, host hold, outstanding queue, and terminal assignment state. An invalid funding envelope aborts the whole rebuild and preserves the incoming projection. Rebuilding never adds journal facts.",
		authority:
			"packages/internal/ci/README.md, Lease stores and Apply routing and budgets; packages/ci-gh-actions/README.md, rate reattestation",
		limits:
			"One private SQLite partition with a funded workflow job, a second queued job and a renewed Sandbox price. Valid stale rows are used to distinguish actual reconstruction from reading previously correct materializations.",
	},
	histories: ["complete journal", "configuration payload missing"],
	model(history) {
		const restored = history === "complete journal";
		return {
			outcome: restored ? "restored" : "invalid configuration",
			revision: restored ? 2 : null,
			expiry: restored ? expiry : null,
			holds: restored ? [[1, 8]] : [],
			waiting: restored ? [2] : [9],
			assigned: false,
			control: restored ? '{"enabled":true}' : null,
			orphan: restored ? null : '{"enabled":false}',
			unchangedJournal: true,
		};
	},
	driver(history, observe) {
		const db = new DatabaseSync(":memory:");
		const store = new LeaseStore(":memory:", db, {
			providers: oracleProviders,
		});
		try {
			const config = create(ConfigurationSchema, fixture);
			const account = config.accounts[0];
			const github = account?.offers[0];
			if (!account || !github)
				throw new Error("missing connected GitHub account");
			Object.assign(account, {
				maxRuntimeMinutes: 1,
				startupMinutes: 1,
				budgetMicros: 100,
			});
			Object.assign(github, {
				enabled: true,
				bridgeAcknowledged: true,
				observedAt: at,
				validUntil: oldExpiry,
				budgetMicros: 100,
				priceMicrosPerMinute: 4,
			});
			const sandbox = {
				...github,
				id: "sandbox",
				provider: "vercel",
				backend: "sandbox",
				providerAccountId: "sandbox-team",
				enabled: false,
				priceMicrosPerMinute: 0,
				sourceUrl: "https://vercel.com/docs/sandbox/pricing",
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
			};
			account.offers.push(sandbox);
			store.configure(config, 0, at);
			store.reattestRate(
				{
					accountId: account.id,
					offerId: sandbox.id,
					checkedAt: at,
					validUntil: expiry,
					sourceUrl: sandbox.sourceUrl,
				},
				1,
				at,
			);
			store.putControlRecord("routing", account.id, '{"enabled":true}', at);
			const funded = job(1);
			store.queue(funded, at);
			const lease = store.reserve(account, funded, at);
			if (!lease) throw new Error("published offer must fund a host");
			store.observe(
				{ ...funded, action: "in_progress", runnerName: lease.runnerName },
				at,
			);
			store.observe(
				{ ...funded, action: "completed", runnerName: lease.runnerName },
				at,
			);
			store.queue(job(2), at);

			db.exec(
				"DELETE FROM configuration_state; DELETE FROM leases; DELETE FROM pending_jobs; DELETE FROM control_records;",
			);
			db.prepare("INSERT INTO pending_jobs(job_key,body) VALUES(?,?)").run(
				"1:9:1",
				toJsonString(JobSchema, job(9)),
			);
			const orphan = create(ControlRecordSchema, {
				key: "orphan",
				accountId: account.id,
				bodyJson: '{"enabled":false}',
				updatedAt: at,
			});
			db.prepare("INSERT INTO control_records(key,body) VALUES(?,?)").run(
				orphan.key,
				toJsonString(ControlRecordSchema, orphan),
			);
			if (history === "configuration payload missing") {
				const invalid = create(CiEventSchema, {
					type: "ci.ConfigurationChanged",
					at,
					detail: JSON.stringify({ revision: 3, updatedAt: at }),
				});
				db.prepare("INSERT INTO events(body) VALUES (?)").run(
					toJsonString(CiEventSchema, invalid),
				);
			}
			const journal = JSON.stringify(store.events());
			let outcome = "restored";
			try {
				store.rebuild();
			} catch (error) {
				outcome =
					error instanceof Error &&
					error.message === "missing configuration in CI financial history"
						? "invalid configuration"
						: "unreadable journal";
			}
			try {
				const state = store.configuration();
				observe("rebuilt partition", {
					outcome,
					revision: state?.revision ?? null,
					expiry:
						state?.configuration.accounts[0]?.offers.find(
							(offer) => offer.id === "sandbox",
						)?.validUntil ?? null,
					holds: store
						.all()
						.map((entry) => [entry.jobId, entry.reservedPaidMicros]),
					waiting: store.pendingJobs().map((entry) => entry.id),
					assigned: !!store.assignedJob(funded),
					control: store.controlRecord("routing")?.bodyJson ?? null,
					orphan: store.controlRecord("orphan")?.bodyJson ?? null,
					unchangedJournal: JSON.stringify(store.events()) === journal,
				});
			} catch (error) {
				observe(
					"unreadable projection",
					error instanceof Error ? error.message : "invalid projection",
				);
			}
		} finally {
			store.close();
		}
	},
	check(_history, trace, expected) {
		return differs("partition", law, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "a completed job was still assigned to its funded host",
			law,
			history: { enumerated: 0 },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { ...Object(entry.value), assigned: true },
				})),
		},
	],
});
