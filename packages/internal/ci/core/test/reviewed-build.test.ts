import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { githubCiProviders } from "../../../providers/ci/gh-actions/src/provider-contracts.js";
import { parseConfiguration } from "../src/config.js";
import { parsePipeline } from "../src/execution.js";
import { buildReviewedDelivery } from "../src/reviewed-build.js";
import { LeaseStore } from "../src/store.js";
import { createWorkspaceBackend } from "../src/workspace-backend.js";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const close of cleanup.splice(0)) close();
});
const now = () => "2026-10-27T12:00:00Z";
const digest = (ch: string) => `sha256:${ch.repeat(64)}`;
function setup(
	buildCommand = "require('node:fs').writeFileSync('out','hello')",
) {
	const config = parseConfiguration(
		readFileSync(
			new URL(
				"../data-models/fixtures/valid/configuration.json",
				import.meta.url,
			),
			"utf8",
		),
		githubCiProviders,
	);
	const account = config.accounts[0];
	const offer = account?.offers[0];
	const connection = config.connections[0];
	if (!connection || !account || !offer)
		throw new Error("Configuration required");
	account.maxRuntimeMinutes = 1;
	account.startupMinutes = 1;
	account.budgetMicros = 1000000;
	Object.assign(offer, {
		enabled: true,
		bridgeAcknowledged: true,
		budgetMicros: 1000000,
		observedAt: "2026-10-27T11:00:00Z",
		validUntil: "2026-10-28T11:00:00Z",
	});
	const store = new LeaseStore(":memory:", undefined, {
		providers: githubCiProviders,
	});
	const workspace = mkdtempSync(join(tmpdir(), "ci-review-"));
	cleanup.push(() => {
		store.close();
		rmSync(workspace, { recursive: true, force: true });
	});
	const state = store.configure(config, 0, now());
	const revision = {
		commit: "a".repeat(40),
		sourceDigest: digest("a"),
		settingsDigest: digest("b"),
		lockDigest: digest("c"),
	};
	const target = {
		accountId: account.id,
		repositoryId: connection.repositoryId,
		installationId: connection.installationId,
		ref: "refs/heads/main",
		revision,
		paths: ["src"],
		environment: "staging",
		configurationRevision: state.revision,
		location: "local" as const,
		architecture: "arm64",
		toolchainDigest: digest("d"),
		pipeline: parsePipeline(
			JSON.stringify({
				id: "review",
				accountId: account.id,
				steps: [
					{
						id: "build",
						argv: [process.execPath, "-e", buildCommand],
						cwd: ".",
					},
				],
				artifactPaths: ["out"],
				timeoutSeconds: 20,
			}),
		),
	};
	const builder = {
		location: target.location,
		architecture: target.architecture,
		toolchainDigest: target.toolchainDigest,
		offerId: offer.id,
		sourceDigest: revision.sourceDigest,
		production: false,
		observedAt: offer.observedAt,
		validUntil: offer.validUntil,
		backend: createWorkspaceBackend({ workspace, kind: offer.backend }),
	};
	const authority = {
		now,
		store,
		builders: [builder],
		resolve: async () => ({
			...revision,
			paths: ["src/index.ts"],
			complete: true,
		}),
	};
	const event = {
		id: "delivery",
		repositoryId: connection.repositoryId,
		installationId: connection.installationId,
		ref: target.ref,
		commit: revision.commit,
		actorId: connection.dispatcherActorId,
		trigger: "push" as const,
		fork: false,
	};
	return {
		event,
		authority,
		target,
		store,
		builder,
		revision,
		config,
		connection,
	};
}
it("admits one matching push, checks artifact bytes and reuses only exact authorized builds", async () => {
	const h = setup();
	const run = () => buildReviewedDelivery(h.authority, h.target, h.event);
	const [one, two] = await Promise.all([run(), run()]);
	const first = one.status === "verified" ? one : two;
	if (first.status !== "verified") throw new Error(first.reason);
	expect([one.status, two.status].sort()).toEqual(["ignored", "verified"]);
	expect(first.proof.transferredArtifactBytes).toBe(5);
	expect(first.proof.artifactDigests[0]).toBe(
		"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
	);
	expect(await run()).toMatchObject({ reason: "duplicate-delivery" });
	const rerun = {
		...h.event,
		trigger: "workflow_dispatch" as const,
		id: "again",
		runId: 71,
		runAttempt: 1,
	};
	const warm = await buildReviewedDelivery(h.authority, h.target, rerun);
	expect(
		await buildReviewedDelivery(h.authority, h.target, {
			...rerun,
			id: "redelivery",
		}),
	).toMatchObject({ reason: "duplicate-delivery" });
	expect(warm).toMatchObject({
		proof: {
			requestedBy: rerun.actorId,
			cache: "verified-hit",
			transferredArtifactBytes: 0,
		},
	});
	expect(h.store.all()).toHaveLength(1);
	h.revision.lockDigest = digest("f");
	const changed = await buildReviewedDelivery(h.authority, h.target, {
		...rerun,
		id: "changed",
		runId: 72,
	});
	expect(changed).toMatchObject({
		proof: { cache: "cold-or-input-changed", transferredArtifactBytes: 5 },
	});
	expect(h.store.all()).toHaveLength(2);
}, 30000);
it("withholds protected builds on changed source, configuration or authority", async () => {
	const h = setup();
	for (const patch of [
		{ fork: true },
		{ repositoryId: 2 },
		{ installationId: 3 },
		{ ref: "refs/heads/other" },
		{ actorId: 42, trigger: "workflow_dispatch" as const },
	])
		expect(
			(
				await buildReviewedDelivery(h.authority, h.target, {
					...h.event,
					...patch,
				})
			).status,
		).toBe("ignored");
	const current = await h.authority.resolve();
	for (const patch of [
		{ commit: "b".repeat(40) },
		{ complete: false },
		{ paths: ["src-old/file"] },
	]) {
		const result = await buildReviewedDelivery(
			{ ...h.authority, resolve: async () => ({ ...current, ...patch }) },
			h.target,
			h.event,
		);
		expect(result.status).toBe("ignored");
	}
	for (const patch of [
		{ production: true },
		{ architecture: "x64" },
		{ toolchainDigest: digest("f") },
		{ sourceDigest: digest("f") },
		{ validUntil: now() },
	]) {
		expect(
			await buildReviewedDelivery(
				{ ...h.authority, builders: [{ ...h.builder, ...patch }] },
				h.target,
				h.event,
			),
		).toMatchObject({ reason: "no-eligible-builder" });
	}
	h.connection.allowedRefs = ["refs/heads/review"];
	h.store.configure(h.config, 1, now());
	expect(
		await buildReviewedDelivery(h.authority, h.target, h.event),
	).toMatchObject({ reason: "reconnect-or-review-configuration" });
	h.config.connections = [];
	h.store.configure(h.config, 2, now());
	expect(
		await buildReviewedDelivery(
			h.authority,
			{ ...h.target, configurationRevision: 3 },
			h.event,
		),
	).toMatchObject({ reason: "reconnect-or-review-configuration" });
	expect(h.store.all()).toHaveLength(0);
});

it("withholds a superseded result and rejects a foreign account before cache lookup", async () => {
	const h = setup();
	let reads = 0;
	const joined = await buildReviewedDelivery(
		{
			...h.authority,
			resolve: async () => ({
				...(await h.authority.resolve()),
				commit: reads++ === 0 ? h.event.commit : "b".repeat(40),
			}),
		},
		h.target,
		h.event,
	);
	expect(joined).toEqual({ status: "ignored", reason: "superseded" });
	const foreign = await buildReviewedDelivery(
		h.authority,
		{ ...h.target, accountId: "foreign" },
		{ ...h.event, id: "another" },
	);
	expect(foreign).toEqual({
		status: "ignored",
		reason: "reconnect-or-review-configuration",
	});
	expect(h.store.all()).toHaveLength(1);
}, 30000);

it("starts a new authorized execution only after terminal failure and reuses its verified result", async () => {
	const h = setup(
		"const fs=require('node:fs');if(!fs.existsSync('attempt')){fs.writeFileSync('attempt','1');process.exit(1)}fs.writeFileSync('out','hello')",
	);
	expect(
		await buildReviewedDelivery(h.authority, h.target, h.event),
	).toMatchObject({ reason: "build-failed" });
	const dispatch = {
		...h.event,
		trigger: "workflow_dispatch" as const,
		id: "dispatch",
		runId: 81,
		runAttempt: 1,
	};
	for (const patch of [{ runId: 0 }, { runAttempt: 2 }])
		expect(
			await buildReviewedDelivery(h.authority, h.target, {
				...dispatch,
				...patch,
			}),
		).toMatchObject({ reason: "unapproved-rerun" });
	const success = await buildReviewedDelivery(h.authority, h.target, dispatch);
	if (success.status !== "verified") throw new Error(success.reason);
	expect(success.proof).toMatchObject({
		executionId: expect.stringMatching(/_retry1$/u),
		runId: 81,
		runAttempt: 1,
		cache: "cold-or-input-changed",
	});
	expect(
		await buildReviewedDelivery(h.authority, h.target, {
			...dispatch,
			id: "another-transport",
		}),
	).toMatchObject({ reason: "duplicate-delivery" });
	expect(
		await buildReviewedDelivery(h.authority, h.target, {
			...dispatch,
			id: "new-dispatch",
			runId: 82,
		}),
	).toMatchObject({
		proof: { executionId: success.proof.executionId, cache: "verified-hit" },
	});
	expect(h.store.all()).toHaveLength(2);
}, 30000);
it("holds an authorized rerun while another lease is running or uncertain", async () => {
	const h = setup();
	let entered: () => void;
	let finish: () => void;
	const started = new Promise<void>((r) => {
		entered = r;
	});
	const held = new Promise<void>((r) => {
		finish = r;
	});
	h.builder.backend = {
		...h.builder.backend,
		open: async () => {
			entered();
			await held;
			throw new Error("Unknown allocation");
		},
	};
	const current = buildReviewedDelivery(h.authority, h.target, h.event);
	await started;
	const dispatch = (runId: number) =>
		buildReviewedDelivery(h.authority, h.target, {
			...h.event,
			trigger: "workflow_dispatch",
			id: `attempt-${runId}`,
			runId,
			runAttempt: 1,
		});
	expect(await dispatch(101)).toMatchObject({
		reason: "build-reconciliation-required",
	});
	finish();
	expect(await current).toMatchObject({ reason: "build-uncertain" });
	expect(await dispatch(102)).toMatchObject({
		reason: "build-reconciliation-required",
	});
	expect(h.store.all()).toHaveLength(1);
}, 30000);

it("requires a literal completeness verdict before dispatch and again before returning artifacts", async () => {
	const h = setup();
	const sample = await h.authority.resolve();
	for (const value of ["false", 1, { complete: false }, null, undefined]) {
		const untyped = Object.defineProperty({ ...sample }, "complete", { value });
		const result = await buildReviewedDelivery(
			{ ...h.authority, resolve: async () => untyped },
			h.target,
			h.event,
		);
		expect(result).toEqual({
			status: "ignored",
			reason: "stale-or-incomplete-source",
		});
	}
	expect(h.store.all()).toHaveLength(0);
	let reads = 0;
	const final = await buildReviewedDelivery(
		{
			...h.authority,
			resolve: async () =>
				++reads === 1
					? sample
					: Object.defineProperty({ ...sample }, "complete", {
							value: "false",
						}),
		},
		h.target,
		h.event,
	);
	expect(final).toEqual({ status: "ignored", reason: "superseded" });
	expect(h.store.all()).toHaveLength(1);
}, 30000);
