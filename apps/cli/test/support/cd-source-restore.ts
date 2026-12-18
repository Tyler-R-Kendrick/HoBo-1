import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	createReleaseEnablement,
	type UpgradeCheckpoint,
} from "@hobo/cd-core/compose";
import {
	createPlanGeneration,
	inspectReleasePlan,
} from "@hobo/cd-core/promotion";
import type { OperationProvider } from "@hobo/cd-core/reconcile";
import { expect } from "vitest";
import { installMachine } from "../../src/cd-machine.js";
import { parseCdReleaseArguments } from "../../src/cd-release-command.js";
import { stageReleaseApplication } from "../../src/cd-release-sources.js";
import type { releaseFixture } from "./cd-release-inputs.js";

const hash = (key: string) => sha256Digest(Buffer.from(key));
const unused = async (): Promise<never> => {
	throw new Error("Unsupported release path");
};
type Fixture = Awaited<ReturnType<typeof releaseFixture>>;
export async function verifyRetainedDeployment(
	home: string,
	fixture: Fixture,
	projection: UpgradeCheckpoint,
) {
	const { runtime, id, delivery, digest } = fixture;
	const { ctx, store } = runtime;
	const { tenant } = ctx;
	const { app } = delivery.release;
	const expiresAt = ctx.now() + 60000;
	const target = {
		app,
		campId: "east/shop",
		account: "sandbox",
		project: "shop",
		provider: "machine",
		environment: "stage",
		resourceId: "isolated",
	};
	const action = {
		type: "static",
		os: "portable",
		arch: "universal",
		subject: "content",
		mediaType: "application/gzip",
		runtime: "browser",
		approvalScope: "stage",
		recovery: "restore",
		operation: "deploy",
		assurance: "identical-bytes",
		unit: "assignments",
		percentages: [100],
	} as const;
	const checked = inspectReleasePlan(
		{
			release: delivery.release,
			generation: 0,
			expiresAt,
			currency: "USD",
			ceilingMinor: 0,
			stepOrder: ["stage"],
			assignments: [
				{
					target,
					operation: action.operation,
					runtime: action.runtime,
					mediaType: action.mediaType,
					approvalScope: action.approvalScope,
					recovery: action.recovery,
					assurance: action.assurance,
					exposure: { unit: action.unit, percent: 100 },
					stepId: "stage",
					memberKey: "web",
					predecessorId: "0.9.0",
					stateVersion: "1",
					dependencyIds: [],
					costMinor: 0,
					configDigest: hash("config"),
					secretVersionDigests: [],
					evidenceDigests: [digest],
					policyVersion: hash("policy"),
					compatibilityDigest: hash("compatible"),
					probe: {
						tenant,
						target,
						revision: "cap-1",
						observedAt: ctx.now(),
						expiresAt,
						actions: [action],
					},
				},
			],
		},
		ctx,
	);
	if (!checked.ok) throw new Error(JSON.stringify(checked.reasons));
	const plan = checked.value;
	const step = plan.assignments[0];
	if (!step) throw new Error("No reviewed step");
	expect(
		(await createPlanGeneration(store, tenant, app).claim(plan, ctx)).accepted,
	).toBe(true);
	const decision = hash(`enable ${plan.planDigest}`);
	let approved: "execute" | "recover" | undefined;
	const gate = createReleaseEnablement({
		tenant,
		store,
		changeAuthority: async () => ({
			approver: hash("reviewer"),
			proposer: hash("publisher"),
			approvedAt: ctx.now(),
			expiresAt,
		}),
		grant: async (cohort, candidate, assignment, intent) =>
			candidate.planDigest === plan.planDigest &&
			cohort.targetId === step.targetId &&
			assignment.memberKey === "web" &&
			approved === (intent === "recover" ? "recover" : "execute")
				? {
						version: 1,
						workerVersion: 2,
						approvedAt: ctx.now(),
						expiresAt,
						decision: hash(plan.planDigest + intent + step.targetId),
					}
				: undefined,
		migration: async () => ({
			projection,
			reader: {
				mode: "active",
				expectedDigest: projection.digest,
				writers: [{ version: 2, drained: false }],
			},
		}),
	});
	const cohort = {
		tenant,
		app,
		targetId: step.targetId,
		capability: step.operation,
	};
	expect(
		(
			await gate.change(
				{ cohort, expectedVersion: 0, mode: "enabled", approval: decision },
				ctx,
			)
		).ok,
	).toBe(true);
	const root = join(home, "machine");
	const provider: OperationProvider = {
		idempotent: true,
		observe: unused,
		async send(ref) {
			const stage = await stageReleaseApplication(runtime, id, "web");
			if (!stage.ok || !stage.value.retention.offline)
				throw new Error("Not recoverable offline");
			const { application, binding } = stage.value;
			const release = {
				app: application,
				owner: tenant,
				freight: binding.freightId,
				fence: ref.fence,
				signal: new AbortController().signal,
				write: true,
			};
			const destination = { type: "machine" as const, root };
			if (!(await installMachine(destination, release)))
				throw new Error("Failed to activate");
			if (!(await installMachine(destination, { ...release, write: false })))
				throw new Error("Readback mismatch");
			return sha256Digest(
				await readFile(
					join(root, binding.freightId.slice(7), application.spec.entry),
				),
			);
		},
	};
	const ports = {
		store,
		tenant,
		holds: unused,
		inspect: unused,
		provider: () => provider,
	};
	const forward = gate
		.controller(plan, {
			...ports,
			dispatch: unused,
			current: unused,
			lease: unused,
			observe: unused,
		})
		.provider(step);
	const restore = gate
		.recovery(plan, {
			...ports,
			authorize: unused,
			candidates: unused,
			observations: unused,
		})
		.provider(step, step.stateVersion);
	const expected = hash("<!doctype html><title>verified</title>");
	for (const verb of ["execute", "recover"] as const) {
		const cli = parseCdReleaseArguments([
			verb,
			"--app",
			app,
			"--subject",
			id,
			"--plan-digest",
			plan.planDigest,
			"--expected-version",
			"1",
			"--reason",
			"isolated application qualification",
			"--idempotency-key",
			verb,
			"--reviewed",
		]);
		if (
			cli?.kind !== "action" ||
			cli.request.verb !== verb ||
			cli.request.subjectId !== id
		)
			throw new Error("Invalid approval command");
		const worker = verb === "execute" ? forward : restore;
		const ref = {
			operationId: hash(verb),
			requestDigest: hash(JSON.stringify(cli.request)),
			fence: verb === "execute" ? 1n : 2n,
		};
		await mkdir(root);
		await expect(worker.send(ref, ctx)).rejects.toThrow(
			"Release capability blocked",
		);
		expect(await readdir(root)).toEqual([]);
		approved = verb;
		expect(await worker.send(ref, ctx)).toBe(expected);
		approved = undefined;
		await rm(root, { recursive: true });
	}

	let recovery = 2;
	return async () => {
		approved = "recover";
		const operationId = hash(`restore attempt ${++recovery}`);
		await mkdir(root);
		try {
			await expect(
				restore.send(
					{ operationId, requestDigest: operationId, fence: BigInt(recovery) },
					ctx,
				),
			).rejects.toThrow("Not recoverable offline");
			expect(await readdir(root)).toEqual([]);
		} finally {
			approved = undefined;
			await rm(root, { recursive: true });
		}
	};
}
