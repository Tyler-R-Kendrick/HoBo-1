import { admit } from "./admit.ts";
import { installNodeSqlite } from "./.current/packages/internal/providers/data/node-sqlite/src/index.ts";
import { SqliteStrictFleetStore } from "./.current/packages/internal/ci/core/src/fleet/sqlite-strict-store.ts";
import * as fleet from "./.current/packages/internal/ci/core/src/fleet/parse.ts";
import {
	nativeMachineLabel,
	machineFit,
} from "./.sdk/packages/internal/ci/core/src/runner-order/machine-spec.ts";
import {
	machineManifest,
	resolveMachineDeclaration,
} from "./.sdk/packages/internal/ci/core/src/runner-order/machine-declaration.ts";
import { githubMachineTypes } from "./.sdk/packages/internal/providers/ci/runner-catalog/src/machine-catalog.ts";
import { runnerAccessPolicies } from "./.sdk/packages/internal/providers/ci/runner-catalog/src/access-policies.ts";
import { evaluateRunnerAccess } from "./.sdk/packages/internal/ci/core/src/runner-access.ts";
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { parse } from "yaml";
import assert from "node:assert/strict";

const repository = "Tyler-R-Kendrick/HoBo-1";
const repositoryId = 1470849809;
const ownerId = 145080887;
const source = readFileSync(".hobo/probe.yml", "utf8");
const config = JSON.parse(readFileSync(".hobo/ci.json", "utf8"));
const policy = JSON.parse(readFileSync("request.json", "utf8"));
const now = () => new Date().toISOString();
const hash = (data: unknown) =>
	createHash("sha256").update(JSON.stringify(data)).digest("hex");
const env = process.env;
const runId = env.GITHUB_RUN_ID;
const dataId = repositoryId + "-" + runId + "-1";
const db = join(env.RUNNER_TEMP!, "fleet-" + dataId + ".sqlite");
const accountId = "github-" + ownerId;
const claimId = "claim-" + dataId;
const slotId = "slot-" + dataId;
const capacityGroupId = "payload-" + dataId;
const profileId = "jog-payload";
const pipelineWorker = (job: any) => "hobo-payload-" + job.id;
const pipelineDigest = hash([source, config, env.GITHUB_SHA]);
const key = {
	pipelineExecution: {
		kind: "github-native-payload",
		engineId: "gh-actions",
		accountId,
		pipelineId: dataId,
		pipelineDigest,
	},
};
const message = (reader: Function, record: object) =>
	reader(JSON.stringify(record));

async function github(path: string) {
	const result = await fetch(
		"https://api.github.com/repos/" +
			repository +
			"/actions/runs/" +
			runId +
			path,
		{
			headers: {
				Authorization: "Bearer " + env.GH_TOKEN,
				Accept: "application/vnd.github+json",
			},
			redirect: "error",
			signal: AbortSignal.timeout(8000),
		},
	);
	assert(result.ok, "GitHub read failed " + result.status);
	return result.json();
}

function validateRun(run: any) {
	assert.match(runId!, /^[1-9][0-9]+$/);
	assert.match(env.GITHUB_SHA!, /^[0-9a-f]{40}$/);
	assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
	assert.equal(env.GITHUB_REPOSITORY, repository);
	assert.equal(run.repository.id, repositoryId);
	assert.equal(run.repository.private, false);
	assert.equal(run.head_repository.id, repositoryId);
	assert.equal(run.repository.owner.id, ownerId);
	assert.equal(run.actor.id, ownerId);
	assert.equal(run.triggering_actor.id, ownerId);
	assert.equal(run.event, "push");
	assert.equal(String(run.id), runId);
	assert.equal(run.run_attempt, 1);
	assert.equal(run.head_sha, env.GITHUB_SHA);
	assert.equal(run.head_branch, "codex/hobo-jog-main-e304e5c");
	assert.equal(run.conclusion, null);
	// GitHub may still report queued while a sibling is awaiting a runner.
	// Only claim and settle can use that snapshot, after verifying the live job.
	assert(run.status === "in_progress" || run.status === "queued");
}

function route() {
	const job = parse(source).jobs.payload;
	assert.equal(job["runs-on"], "hobo");
	assert.equal(job["timeout-minutes"], 3);
	assert.deepEqual(job.steps, [{ uses: "./.github/actions/measure" }]);
	assert.equal(policy.repository, repository);
	assert.equal(policy.mode, "discovery-only");
	assert.deepEqual(config.runnerOrder.steps, [{ key: "jog" }]);
	const spec = resolveMachineDeclaration(config.machine);
	const manifest = machineManifest(spec);
	assert.equal(manifest.hash, policy.manifest);
	assert.deepEqual(
		manifest.requirements.labels,
		config.machine.requirements.labels,
	);
	assert.equal(manifest.unknown, "probe");
	assert.deepEqual(spec, policy.machine);
	assert.equal(spec.unknown, "probe");
	const provider = config.runnerOrder.steps[0].key;
	const offers = githubMachineTypes(provider, false, runId!);
	const label = nativeMachineLabel(offers, spec);
	assert.equal(label, "jog");
	assert.equal(
		machineFit(spec, offers.find((x) => x.label === label)?.capacity),
		"fit",
	);
	const target = { provider, label, repository, visibility: "public" as const };
	const request = { ...target, event: "push", fork: false, runId, attempt: 1 };
	const admission = evaluateRunnerAccess(runnerAccessPolicies.jog, request, {
		ownerType: "user",
		nowMs: Date.now(),
		observations: [
			{
				...target,
				ownerType: "user",
				observedAt: new Date(Date.now() - 1).toISOString(),
				run: {
					event: "push",
					runId,
					attempt: 1,
					actor: "admin",
					triggeringActor: "admin",
				},
			},
		],
	});
	assert.equal(admission.outcome, "unknown");
	assert.deepEqual([...admission.reasons].sort(), [...policy.missing].sort());
	assert.equal(policy.admission, admission.outcome);
	assert.equal(policy.provider, provider);
	assert.equal(policy.label, label);
	assert.equal(policy.visibility, target.visibility);
	assert.equal(policy.event, request.event);
	assert(
		admission.reasons.every((c) =>
			[
				"provider.installed",
				"repository.selected",
				"repository.enabled",
				"provider.credits",
				"provider.size",
			].includes(c),
		),
	);
	return {
		source: job["runs-on"],
		provider,
		label,
		admission: admission.outcome,
		unknown: admission.reasons,
		manifest: manifest.hash,
		requirements: manifest.requirements,
		pipelineDigest,
	};
}

function verifiedJob(jobs: any[]) {
	const rows = jobs.filter((j) => j.name === "native-payload");
	assert.equal(rows.length, 1);
	const job = rows[0];
	assert.equal(job.status, "in_progress");
	assert.equal(job.conclusion, null);
	assert.equal(job.run_attempt, 1);
	assert.equal(String(job.run_id), runId);
	assert.equal(job.head_sha, env.GITHUB_SHA);
	assert.deepEqual(job.labels, ["jog"]);
	assert(Number.isSafeInteger(job.id) && job.id > 0);
	assert(Number.isSafeInteger(job.runner_id) && job.runner_id > 0);
	assert.match(job.runner_name, /^jog-[a-zA-Z0-9-]+$/);
	assert.equal(job.runner_name, env.RUNNER_NAME);
	return job;
}

async function claim(job: any, plan: ReturnType<typeof route>) {
	const store = new SqliteStrictFleetStore(db);
	try {
		const at = now();
		const offerId = "jog";
		const offerObservationHash = hash({
			plan,
			runner: job.runner_name,
			job: job.id,
		});
		const incarnationId = "controller-" + dataId;
		await store.initialize();
		await store.createIncarnation(
			message(fleet.parseControllerIncarnation, {
				id: incarnationId,
				createdAt: at,
				reason: "bootstrap",
			}),
		);
		await store.putExecutionProfile(
			message(fleet.parseExecutionProfile, {
				id: profileId,
				os: "linux",
				architecture: "x64",
				isolation: "trusted-process",
				lifecycle: "ephemeral-environment",
				guarantee: "start-fenced",
			}),
		);
		await store.putOfferAdmission(
			message(fleet.parseOfferAdmission, {
				offerId,
				accountId,
				observationHash: offerObservationHash,
				policyRevision: 1,
				state: "active",
			}),
		);
		await store.putCapacityGroup(
			message(fleet.parseCapacityGroup, {
				id: capacityGroupId,
				accountId,
				approvedUnits: 1,
				reservedUnits: 0,
				seq: 0,
				state: "active",
			}),
		);
		await store.intake(
			message(fleet.parseCiDemand, {
				key,
				state: "observed",
				firstObservedAt: at,
				lastObservedAt: at,
				policyRevision: 1,
				requiredProfileId: profileId,
				source: "pipeline",
				sourceDeliveryIds: [String(job.id)],
			}),
		);
		const bindingSecret = randomBytes(32).toString("hex");
		const bindingSecretHash = createHash("sha256")
			.update(bindingSecret)
			.digest("hex");
		const slot = message(fleet.parseRunnerSlot, {
			id: slotId,
			accountId,
			offerId,
			workerBindingId: "runner-" + job.runner_id,
			profileId,
			runnerName: pipelineWorker(job),
			state: "reserved",
			capacityGroupId,
			capacityCostUnits: 1,
			policyHash: hash(config),
			offerObservationHash,
			quoteHash: hash({
				provider: plan.provider,
				label: plan.label,
				scope: "one-payload",
			}),
			bindingSecretHash,
			incarnationId,
			createdAt: at,
		});
		const effectId = "verify-" + job.id;
		const effect = message(fleet.parseEffect, {
			id: effectId,
			subjectType: "runner-slot",
			subjectId: slotId,
			kind: "github.bind-payload",
			sequence: 1,
			state: "planned",
			idempotencyKey: effectId,
			externalLocator: job.runner_name,
			createdAt: at,
			providerScope: "github:" + repositoryId + ":" + job.id,
		});
		const outbox = message(fleet.parseOutbox, {
			id: "delivery-" + job.id,
			effectId,
			state: "pending",
			availableAt: at,
			createdAt: at,
		});
		await store.reserveCapacity({
			demandKey: message(fleet.parseExecutionKey, key),
			slot,
			effect,
			outbox,
			expectedCapacitySeq: 0,
			expectedPolicyRevision: 1,
		});
		const worker = {
			effectId,
			workerId: "runner-" + job.runner_id,
			ownerEpoch: 1,
		};
		const delivery = await store.claimEffect({ ...worker, leaseMs: 30000 });
		const fence = { ...worker, fence: delivery.fence };
		await store.markEffectDispatching(fence);
		await store.transitionRunnerSlot(slotId, "reserved", "provisioning");
		await store.transitionRunnerSlot(
			slotId,
			"provisioning",
			"registered",
			String(job.runner_id),
		);
		await store.acknowledgeEffect({ ...fence, outcome: "confirmed" });
		const binding = fleet.parseStartBindingInput({
			slotId,
			claimId,
			key,
			bindingSecret,
			assignment: {
				verified: true,
				accountId,
				runnerName: pipelineWorker(job),
				profileId,
			},
		});
		const bound = await store.bindStart(binding);
		assert.equal(bound.idempotent, false);
		assert.equal((await store.bindStart(binding)).idempotent, true);
		assert.equal(
			(await store.capacityGroup(capacityGroupId))?.reservedUnits,
			1,
		);
		return {
			claimId,
			pipelineWorker: pipelineWorker(job),
			runner: job.runner_name,
			runnerId: job.runner_id,
			jobId: job.id,
			held: 1,
			state: bound.claim.state,
			pipelineDigest,
		};
	} finally {
		store.close();
	}
}

async function settle(job: any, success: boolean) {
	const scratch = join(env.RUNNER_TEMP!, "hobo-proof-" + runId + "-1");
	assert(!existsSync(scratch), "Payload scratch remains");
	const input = {
		claimId,
		state: success ? ("completed" as const) : ("failed" as const),
		teardownConfirmed: true,
	};
	const store = new SqliteStrictFleetStore(db);
	try {
		await store.initialize();
		const slot = await store.runnerSlot(slotId);
		assert.equal(slot?.runnerName, pipelineWorker(job));
		assert.equal(slot?.externalRunnerId, String(job.runner_id));
		assert.equal(
			slot?.offerObservationHash,
			hash({ plan: route(), runner: job.runner_name, job: job.id }),
		);
		const result = await store.completeExecution(input);
		assert.equal(result.settled, true);
		assert.equal(result.capacityReleased, true);
	} finally {
		store.close();
	}
	const reopened = new SqliteStrictFleetStore(db);
	try {
		await reopened.initialize();
		const repeat = await reopened.completeExecution(input);
		assert.equal(repeat.settled, false);
		assert.equal(repeat.capacityReleased, false);
		assert.equal(
			(await reopened.capacityGroup(capacityGroupId))?.reservedUnits,
			0,
		);
		assert.equal(
			(await reopened.executionClaim(message(fleet.parseExecutionKey, key)))
				?.id,
			claimId,
		);
		assert.equal((await reopened.runnerSlot(slotId))?.state, "released");
		return {
			claimId,
			jobId: job.id,
			runnerId: job.runner_id,
			scope: "payload",
			state: repeat.claim.state,
			cleanup: true,
			held: 0,
			replayedRelease: false,
			providerBillingConfirmed: false,
		};
	} finally {
		reopened.close();
	}
}

installNodeSqlite();
async function main() {
	const run = await github("");
	validateRun(run);
	const plan = route();
	const admission = admit(run, policy.machine, plan.label);
	console.log("HOBO_ADMISSION " + JSON.stringify(admission));
	const mode = process.argv[2];
	if (mode === "plan") {
		assert.equal(run.status, "in_progress");
		appendFileSync(
			env.GITHUB_OUTPUT!,
			"runner=" + admission.chosen.runner + "\ndigest=" + pipelineDigest + "\n",
		);
		console.log("HOBO_PLAN " + JSON.stringify(plan));
		return;
	}
	assert.equal(env.EXPECTED_DIGEST, pipelineDigest);
	const job = verifiedJob((await github("/attempts/1/jobs")).jobs);
	if (mode === "claim") {
		console.log("HOBO_CLAIM " + JSON.stringify(await claim(job, plan)));
		return;
	}
	assert.equal(mode, "settle");
	const success = env.PAYLOAD_OUTCOME === "success";
	console.log("HOBO_SETTLEMENT " + JSON.stringify(await settle(job, success)));
	assert.equal(success, true);
}
await main();
