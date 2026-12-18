import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { toJson } from "@bufbuild/protobuf";
import type { Connection, Lease } from "./_generated/ci_pb.js";
import { PipelineSchema } from "./_generated/ci_pb.js";
import {
	createArtifact,
	type ParsedPipeline,
	type PipelineBackend,
	parsePipeline,
	parseRelativePath,
	supportsPipeline,
} from "./execution.js";
import { PipelineScheduler } from "./scheduler.js";
import { type LeaseStore, pipelineInputDigest } from "./store.js";
import { isWebhookDeliveryId } from "./webhook-inbox.js";

type Revision = Readonly<{
	commit: string;
	sourceDigest: string;
	lockDigest: string;
	settingsDigest: string;
}>;
export type ReviewedBranch = Readonly<{
	repositoryId: number;
	accountId: string;
	installationId: number;
	ref: string;
	paths: readonly string[];
	environment: string;
	revision: Revision;
	configurationRevision: number;
	pipeline: ParsedPipeline;
	location: "local" | "dedicated" | "hosted";
	architecture: string;
	toolchainDigest: string;
}>;
export type Delivery = Readonly<{
	id: string;
	repositoryId: number;
	installationId: number;
	ref: string;
	commit: string;
	fork: boolean;
	trigger: "push" | "workflow_dispatch";
	actorId: number;
	runId?: number;
	runAttempt?: number;
}>;
type Builder = Readonly<{
	location: ReviewedBranch["location"];
	architecture: string;
	toolchainDigest: string;
	production: boolean;
	sourceDigest: string;
	offerId: string;
	observedAt: string;
	validUntil: string;
	backend: PipelineBackend;
}>;
export type BuildAuthority = Readonly<{
	store: LeaseStore;
	now: () => string;
	builders: readonly Builder[];
	resolve: (
		connection: Connection,
		ref: string,
		commit: string,
	) => Promise<Revision & { paths: readonly string[]; complete: boolean }>;
}>;

function hash(parts: readonly (string | number | readonly string[])[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function enrolled(store: LeaseStore, target: ReviewedBranch) {
	const state = store.configuration();
	if (!state || state.revision !== target.configurationRevision)
		return undefined;
	const account = state.configuration.accounts.find(
		(item) => item.id === target.accountId,
	);
	const connection = state.configuration.connections.find(
		(item) =>
			item.repositoryId === target.repositoryId &&
			item.accountId === target.accountId &&
			item.installationId === target.installationId,
	);
	if (
		!account ||
		!connection ||
		connection.isolatedOnly ||
		!connection.trustedRepositoryAcknowledged ||
		!connection.allowedRefs.includes(target.ref)
	)
		return undefined;
	return { account, connection };
}

function ignore(reason: string) {
	return { status: "ignored" as const, reason };
}

function builderReason(target: ReviewedBranch, b: Builder, time: number) {
	if (b.sourceDigest !== target.revision.sourceDigest) return "source-mismatch";
	if (b.production !== false) return "production-host";
	if (b.location !== target.location) return "wrong-location";
	if (b.architecture !== target.architecture) return "architecture-mismatch";
	if (b.toolchainDigest !== target.toolchainDigest) return "toolchain-mismatch";
	if (!(Date.parse(b.observedAt) <= time && time < Date.parse(b.validUntil)))
		return "stale-capability";
	if (!supportsPipeline(b.backend, target.pipeline))
		return "unsupported-pipeline";
	return undefined;
}

function reviewed(source: Revision, target: ReviewedBranch) {
	return (
		source.commit === target.revision.commit &&
		source.sourceDigest === target.revision.sourceDigest &&
		source.settingsDigest === target.revision.settingsDigest &&
		source.lockDigest === target.revision.lockDigest
	);
}

function accepted(
	target: ReviewedBranch,
	event: Delivery,
	connection: Connection,
) {
	if (
		event.fork !== false ||
		event.repositoryId !== target.repositoryId ||
		event.installationId !== target.installationId
	)
		return "untrusted-repository";
	if (
		!isWebhookDeliveryId(event.id) ||
		!Number.isSafeInteger(event.actorId) ||
		event.actorId < 1
	)
		return "invalid-delivery";
	if (
		event.ref !== target.ref ||
		!connection.allowedEvents.includes(event.trigger)
	)
		return "unreviewed-ref";
	if (
		event.trigger === "workflow_dispatch" &&
		(event.actorId !== connection.dispatcherActorId ||
			!Number.isSafeInteger(event.runId) ||
			(event.runId ?? 0) < 1 ||
			event.runAttempt !== 1)
	)
		return "unapproved-rerun";
	if (event.trigger !== "workflow_dispatch" && event.trigger !== "push")
		return "unsupported-trigger";
	if (
		event.commit !== target.revision.commit ||
		!/^[a-f0-9]{40}$/u.test(event.commit)
	)
		return "unreviewed-revision";
	if (
		!/^[a-zA-Z0-9_-]{1,80}$/u.test(target.environment) ||
		!target.paths.length ||
		target.pipeline.accountId !== target.accountId ||
		!target.pipeline.artifactPaths.length
	)
		return "invalid-target";
	for (const value of [
		target.revision.sourceDigest,
		target.revision.lockDigest,
		target.revision.settingsDigest,
		target.toolchainDigest,
	])
		if (!/^sha256:[a-f0-9]{64}$/u.test(value)) return "unverified-input";
	return undefined;
}

function checkedPaths(roots: readonly string[], paths: readonly string[]) {
	for (const path of paths) parseRelativePath(path);
	for (const root of roots) if (root !== ".") parseRelativePath(root);
	return paths.some((path) =>
		roots.some(
			(root) => root === "." || path === root || path.startsWith(`${root}/`),
		),
	);
}

function executionFor(
	store: LeaseStore,
	account: string,
	cacheKey: string,
	trigger: Delivery["trigger"],
) {
	const base = `build_${cacheKey}`;
	const grouped = new Map<string, Lease[]>();
	for (const row of store.all()) {
		if (row.accountId !== account || !row.pipelineId.startsWith(base)) continue;
		const group = grouped.get(row.pipelineId) ?? [];
		group.push(row);
		grouped.set(row.pipelineId, group);
	}
	for (let attempt = 0; attempt <= grouped.size; attempt++) {
		const id = attempt === 0 ? base : `${base}_retry${String(attempt)}`;
		const prior = grouped.get(id);
		if (!prior) return { id, hit: false };
		if (
			prior.some(
				(row) => row.state !== "completed" && row.state !== "cancelled",
			)
		)
			return undefined;
		if (
			prior.some(
				(row) =>
					row.state === "completed" && row.result?.status === "succeeded",
			)
		)
			return { id, hit: true };
		if (
			trigger !== "workflow_dispatch" ||
			!prior.every(
				(row) =>
					row.state === "cancelled" ||
					row.result?.status === "failed" ||
					row.result?.status === "cancelled",
			)
		)
			return undefined;
	}
	return undefined;
}
export async function buildReviewedDelivery(
	authority: BuildAuthority,
	review: ReviewedBranch,
	delivery: Delivery,
) {
	const start = performance.now();
	const { store, now, resolve } = authority;
	const target = {
		...review,
		pipeline: parsePipeline(
			JSON.stringify(toJson(PipelineSchema, review.pipeline)),
		),
		paths: [...new Set(review.paths)].sort(),
		revision: { ...review.revision },
	};
	const event = { ...delivery };
	const initial = enrolled(store, target);
	if (!initial) return ignore("reconnect-or-review-configuration");
	const refusal = accepted(target, event, initial.connection);
	if (refusal) return ignore(refusal);
	const choices = authority.builders.map((builder) => ({
		...builder,
		reason: builderReason(target, builder, Date.parse(now())),
	}));
	const chosen = choices.find(
		(b) =>
			!b.reason &&
			initial.account.offers.some(
				(offer) =>
					offer.id === b.offerId &&
					offer.enabled &&
					offer.backend === b.backend.kind,
			),
	);
	if (!chosen)
		return {
			...ignore("no-eligible-builder"),
			reasons: choices.map((b) => b.reason ?? "unavailable-offer"),
		};
	const resolved = await resolve(initial.connection, target.ref, event.commit);
	if (resolved.complete !== true || !reviewed(resolved, target))
		return ignore("stale-or-incomplete-source");
	if (event.trigger === "push" && !checkedPaths(target.paths, resolved.paths))
		return ignore("unrelated-path");
	const keyInputs = [
		target.accountId,
		target.repositoryId,
		target.installationId,
		target.configurationRevision,
		target.ref,
		target.paths,
		target.environment,
		target.location,
		chosen.offerId,
		target.architecture,
		target.toolchainDigest,
		target.revision.sourceDigest,
		target.revision.lockDigest,
		target.revision.settingsDigest,
		pipelineInputDigest(target.pipeline),
	] as const;
	const cacheKey = hash(keyInputs);
	const claimKey =
		event.trigger === "workflow_dispatch"
			? hash([
					"dispatch",
					target.installationId,
					target.repositoryId,
					event.runId ?? 0,
					event.runAttempt ?? 0,
				])
			: hash([
					target.accountId,
					target.repositoryId,
					target.environment,
					target.ref,
					event.commit,
					target.configurationRevision,
				]);
	const receipt = {
		runId: event.runId ?? null,
		runAttempt: event.runAttempt ?? null,
		deliveryId: event.id,
		requestedBy: event.actorId,
		trigger: event.trigger,
		ref: target.ref,
		commit: event.commit,
		sourceDigest: target.revision.sourceDigest,
		environment: target.environment,
		paths: target.paths,
		cacheKey,
		settingsDigest: target.revision.settingsDigest,
	};
	const claim = store.atomic(() => {
		if (
			!enrolled(store, target) ||
			builderReason(target, chosen, Date.parse(now()))
		)
			return "review-expired";
		const eventKey = `build-event:${hash([target.installationId, event.id])}`;
		const operationKey = `build-commit:${claimKey}`;
		if (store.controlRecord(eventKey) || store.controlRecord(operationKey))
			return "duplicate-delivery";
		store.putControlRecord(
			eventKey,
			target.accountId,
			JSON.stringify(receipt),
			now(),
		);
		store.putControlRecord(
			operationKey,
			target.accountId,
			JSON.stringify(receipt),
			now(),
		);
		return undefined;
	});
	if (claim) return ignore(claim);
	const selected = executionFor(
		store,
		target.accountId,
		cacheKey,
		event.trigger,
	);
	if (!selected) return ignore("build-reconciliation-required");
	const { id, hit } = selected;
	const plan = parsePipeline(
		JSON.stringify(toJson(PipelineSchema, { ...target.pipeline, id })),
	);
	const scheduler = new PipelineScheduler(
		store,
		target.accountId,
		new Map([[chosen.offerId, chosen.backend]]),
		now,
	);
	const result = await scheduler.execute(initial.account, plan);
	if (result.status !== "succeeded") return ignore(`build-${result.status}`);
	if (result.artifacts.length !== plan.artifactPaths.length)
		return ignore("incomplete-output");
	const artifacts = [];
	for (const [index, artifact] of result.artifacts.entries()) {
		const checked = await createArtifact(artifact.path, artifact.data);
		if (
			checked.sha256 !== artifact.sha256 ||
			checked.path !== plan.artifactPaths[index]
		)
			return ignore("artifact-mismatch");
		artifacts.push(checked);
	}
	const current = await resolve(initial.connection, target.ref, event.commit);
	if (
		current.complete !== true ||
		!reviewed(current, target) ||
		!enrolled(store, target)
	)
		return ignore("superseded");
	const proof = {
		executionId: id,
		...receipt,
		location: chosen.location,
		offerId: chosen.offerId,
		architecture: target.architecture,
		toolchainDigest: target.toolchainDigest,
		lockDigest: target.revision.lockDigest,
		pipelineDigest: pipelineInputDigest(target.pipeline),
		cache: hit ? "verified-hit" : "cold-or-input-changed",
		artifactDigests: artifacts.map((a) => a.sha256),
		transferredArtifactBytes: hit
			? 0
			: artifacts.reduce((sum, artifact) => sum + artifact.data.byteLength, 0),
		elapsedMs: performance.now() - start,
		coordinatorPeakKiB: process.resourceUsage().maxRSS,
	};
	store.putControlRecord(
		`build-result:${claimKey}`,
		target.accountId,
		JSON.stringify(proof),
		now(),
	);
	return { status: "verified" as const, proof, artifacts };
}
