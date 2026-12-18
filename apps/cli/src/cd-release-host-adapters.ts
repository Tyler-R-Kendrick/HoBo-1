import type {
	CdContext,
	CredentialResolver,
	ReleaseMemberRecord,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import type { ReviewedPlan } from "@hobo/cd-core/promotion";
import {
	type KubeImageChange,
	type KubeImageDeps,
	kubeImageRealizer,
} from "@hobo/cd-kube-fleet";
import {
	executeLambdaRelease,
	type LambdaReleaseArtifact,
	type LambdaReleaseStep,
	type LambdaReleaseTarget,
} from "@hobo/cloud-aws";
import { createCloudflareWorkerVersionAdapter } from "@hobo/cloud-cloudflare";
import { createNetlifyReleaseClient } from "@hobo/cloud-netlify";
import { createVercelProductionAdapter } from "@hobo/cloud-vercel";
import type { HttpTransport, ResourceMutationJournal } from "@hobo-labs/core";
import type { ApplicationBundle } from "./cd-application.js";
import type { HostingMutationScope } from "./hosting-mutation-scope.js";

type WorkerAllocation = Parameters<
	ReturnType<typeof createCloudflareWorkerVersionAdapter>["shift"]
>[0];
export type HostedStep = ReviewedPlan["assignments"][number];
export type HostedBinding = Readonly<{
	target: HostedStep["target"];
	memberKey: string;
}> &
	(
		| Readonly<{
				provider: "netlify";
				credentialRef: string;
				alias: string;
				deployId?: string;
		  }>
		| Readonly<{
				provider: "vercel";
				credentialRef: string;
				domains: [string, ...string[]];
		  }>
		| Readonly<{
				provider: "cloudflare";
				credentialRef: string;
				previous: WorkerAllocation["previous"];
				candidate: WorkerAllocation["candidate"];
		  }>
		| Readonly<{
				provider: "aws-lambda";
				function: LambdaReleaseTarget;
				artifact: LambdaReleaseArtifact;
				version?: string;
		  }>
		| Readonly<{ provider: "kubernetes"; change: KubeImageChange }>
	);
export type HostedTransport = Readonly<{
	credentials: CredentialResolver;
	http: HttpTransport;
	fetchImpl: typeof globalThis.fetch;
	profiles?: KubeImageDeps["profiles"];
}>;
export type HostedCommand = Readonly<{
	step: HostedStep;
	binding: HostedBinding;
	member: ReleaseMemberRecord;
	application?: ApplicationBundle;
	operationId: string;
	observe: boolean;
}>;
export type HostedPorts = HostedTransport &
	Readonly<{
		mutationJournal: ResourceMutationJournal;
		mutationScope: HostingMutationScope;
		authorized(): Promise<boolean>;
	}>;
export type HostedResult = Readonly<{
	remoteReceipt: string;
	observedVersion: string;
}>;
function wrong(): never {
	throw new Error("Unapproved hosted destination or release member.");
}
function pending(): never {
	throw new Error("Hosted release requires independent observation.");
}

function revision(member: ReleaseMemberRecord, step: HostedStep) {
	const { subject } = member;
	if (
		subject.case !== "revision" ||
		subject.value.provider !== step.target.provider ||
		subject.value.account !== step.target.account ||
		subject.value.project !== step.target.project ||
		!subject.value.id
	)
		return wrong();
	return subject.value.id;
}

function imageMatches(
	member: ReleaseMemberRecord,
	image: string,
	application?: ApplicationBundle,
) {
	if (
		member.subject.case !== "content" ||
		!/@sha256:[0-9a-f]{64}$/u.test(image)
	)
		return false;
	if (member.subject.value === image.split("@")[1]) return true;
	return (
		!!application &&
		sha256Digest(application.entry) === member.subject.value &&
		new TextDecoder().decode(application.entry).trim() === image
	);
}

export function checkHostedCommand({
	step,
	member,
	binding,
	application,
}: HostedCommand) {
	const { target, operation, exposure } = step;
	const restore = operation === "restore";
	if (
		application?.spec.services ||
		application?.spec.requirement ||
		application?.spec.migrationId ||
		target.provider !== binding.provider ||
		member.key !== binding.memberKey ||
		step.memberKey !== member.key ||
		(member.subject.case === "revision"
			? "provider-revision"
			: "identical-bytes") !== step.assurance ||
		(operation === "shift"
			? ![5, 25, 100].includes(exposure.percent)
			: exposure.percent !== 100) ||
		(binding.provider === "kubernetes" ? "assignments" : "requests") !==
			exposure.unit ||
		(target.environment !== "production" &&
			!(
				target.environment === "candidate" &&
				operation === "stage" &&
				binding.provider === "netlify"
			))
	)
		wrong();
	if (binding.provider !== "kubernetes") {
		const locator =
			binding.provider === "aws-lambda"
				? binding.function.credentialRef
				: binding.credentialRef;
		if (!/^owner:\/\/[A-Za-z0-9_-]{1,128}$/u.test(locator)) wrong();
	}
	switch (binding.provider) {
		case "netlify":
			if (
				member.type !== "static" ||
				member.subject.case !== "content" ||
				application?.spec.kind !== "static" ||
				binding.alias !== target.resourceId ||
				!(operation === "stage"
					? target.environment === "candidate" && !binding.deployId
					: (operation === "publish" || restore) &&
						binding.deployId &&
						binding.deployId !== step.predecessorId)
			)
				wrong();
			return;
		case "vercel":
			if (
				member.type !== "staged" ||
				!(operation === "promote" || restore) ||
				!binding.domains.includes(target.resourceId) ||
				revision(member, step) === step.predecessorId
			)
				wrong();
			return;
		case "cloudflare": {
			const selected = restore ? binding.previous : binding.candidate;
			if (
				member.type !== "worker" ||
				!(operation === "shift" || restore) ||
				revision(member, step) !== selected.versionId ||
				target.account !== selected.accountId ||
				target.resourceId !== selected.scriptName ||
				(restore ? binding.candidate : binding.previous).versionId !==
					step.predecessorId
			)
				wrong();
			return;
		}
		case "aws-lambda": {
			const { function: fn, artifact } = binding;
			if (
				fn.account !== target.account ||
				fn.region !== target.project ||
				fn.name !== target.resourceId ||
				fn.estimatedCostMinor !== step.costMinor ||
				member.os !== "linux" ||
				member.arch !== (fn.architecture === "x86_64" ? "x64" : "arm64") ||
				member.subject.case !== "content"
			)
				wrong();
			if (artifact.kind === "zip") {
				if (
					member.type !== "lambda" ||
					!application ||
					application.spec.kind !== "lambda" ||
					sha256Digest(application.entry) !== artifact.digest ||
					artifact.digest !== member.subject.value ||
					!["upload", "publish", "shift", "restore"].includes(operation)
				)
					wrong();
			} else if (
				member.type !== "oci" ||
				!imageMatches(member, artifact.imageUri, application) ||
				!artifact.imageUri.endsWith(`@${artifact.digest}`) ||
				!["stage", "deploy", "shift", "restore"].includes(operation)
			)
				wrong();
			if ((operation === "shift" || restore) && !binding.version) wrong();
			return;
		}
		case "kubernetes": {
			const c = binding.change;
			if (
				member.type !== "oci" ||
				member.os !== "linux" ||
				!(operation === "deploy" || restore) ||
				c.campId !== target.campId ||
				c.clusterUid !== target.account ||
				c.namespace !== target.project ||
				c.uid !== target.resourceId ||
				c.resourceVersion !== step.stateVersion ||
				!imageMatches(member, restore ? c.previousImage : c.image, application)
			)
				wrong();
			return;
		}
		default:
			wrong();
	}
}

export async function dispatchHostedCommand(
	command: HostedCommand,
	host: HostedPorts,
	ctx: CdContext,
): Promise<HostedResult> {
	checkHostedCommand(command);
	const { binding, member, step, application, operationId, observe } = command;
	const { target, operation } = step;
	const credentialRef = `hobo-secret://${target.provider}/application`;
	const resolveCredential = async (ref: string) => {
		if (
			ref !== credentialRef ||
			!("credentialRef" in binding) ||
			!(await host.authorized())
		)
			return wrong();
		const { token } = await host.credentials.resolve(
			binding.credentialRef,
			`cd-realize:${target.campId}`,
		);
		if (!token) return wrong();
		return token;
	};
	const { mutationJournal, http } = host;
	if (binding.provider === "netlify") {
		if (!application) return wrong();
		const adapter = createNetlifyReleaseClient({
			credentialRef,
			resolveCredential,
			accountId: target.account,
			siteId: target.project,
			alias: binding.alias,
			mutationJournal,
			fetchImpl: host.fetchImpl,
			authorize: async (request) =>
				request.operationId === operationId &&
				request.action === operation &&
				(await host.authorized()),
		});
		const change = {
			files: application.files,
			operationId,
			expectedDeployId:
				step.predecessorId === "none" ? null : step.predecessorId,
		};
		const deployId = binding.deployId;
		const result =
			operation === "stage"
				? observe
					? await adapter.observeDraft(change)
					: await adapter.stage(change)
				: observe && deployId
					? await adapter.observe(deployId, application.files)
					: deployId && operation === "publish"
						? await adapter.publish({ ...change, deployId })
						: deployId && operation === "restore"
							? await adapter.restore({ ...change, deployId })
							: wrong();
		if (!("files" in result) || (deployId && result.deployId !== deployId))
			return pending();
		return { remoteReceipt: result.deployId, observedVersion: result.deployId };
	}
	if (binding.provider === "vercel") {
		const selection = {
			teamId: target.account,
			projectId: target.project,
			deploymentId: revision(member, step),
			previousDeploymentId: step.predecessorId,
			domains: binding.domains,
		};
		const adapter = createVercelProductionAdapter(
			{
				teamId: target.account,
				resolveCredential,
				mutationJournal,
				mutationScope: host.mutationScope,
				verifyProjectControl: async (input) =>
					input.teamId === target.account &&
					input.projectId === target.project &&
					input.operationId === operationId &&
					(await host.authorized()),
			},
			http,
			credentialRef,
		);
		const result = observe
			? await adapter.reconcile(
					selection,
					operationId,
					operation === "restore" ? "rollback" : "promote",
				)
			: operation === "restore"
				? await adapter.restore(selection, operationId)
				: await adapter.promote(selection, operationId);
		if (
			result.status !== "serving" ||
			result.currentDeploymentId !== selection.deploymentId ||
			!result.domainsConfirmed
		)
			return pending();
		return {
			remoteReceipt: result.currentDeploymentId,
			observedVersion: result.currentDeploymentId,
		};
	}
	if (binding.provider === "cloudflare") {
		const adapter = createCloudflareWorkerVersionAdapter(
			{
				accountId: target.account,
				resolveCredential,
				mutationJournal,
				verifyWorkerControl: async (request) =>
					request.accountId === target.account &&
					request.scriptName === target.resourceId &&
					(await host.authorized()),
			},
			http,
			credentialRef,
		);
		const candidatePercent =
			operation === "restore" ? 0 : step.exposure.percent;
		const payload = {
			previous: binding.previous,
			candidate: binding.candidate,
			operationId,
			expectedDeploymentId: step.stateVersion,
			candidatePercent,
			previousPercent: 100 - candidatePercent,
		};
		const result = observe
			? await adapter.inspect(payload)
			: operation === "restore"
				? await adapter.restore(payload)
				: await adapter.shift(payload);
		if (
			result.status !== "observed" ||
			result.candidatePercent !== candidatePercent
		)
			return pending();
		return {
			remoteReceipt: result.deploymentId,
			observedVersion:
				operation === "restore"
					? result.previousVersionId
					: result.candidateVersionId,
		};
	}
	if (binding.provider === "aws-lambda")
		return lambda(command, binding, host, ctx);
	const profiles = host.profiles;
	if (!profiles) return wrong();
	const adapter = kubeImageRealizer({
		tenant: ctx.tenant,
		profiles,
		http,
		authorize: host.authorized,
	});
	const { change } = binding;
	const restore = operation === "restore";
	const expected = restore
		? { ...change, image: change.previousImage, previousImage: change.image }
		: change;
	if (!observe) {
		const ack = restore
			? await adapter.restore(change, step.stateVersion, ctx)
			: await adapter.apply(change, ctx);
		if (ack.state !== "accepted" || ack.image !== expected.image)
			return pending();
	}
	const result = await adapter.observe(expected, ctx);
	if (
		result.state === "handoff" ||
		!result.resourceVersion ||
		result.image !== expected.image
	)
		return pending();
	return {
		remoteReceipt: result.resourceVersion,
		observedVersion: result.image,
	};
}

async function lambda(
	command: HostedCommand,
	binding: Extract<HostedBinding, { provider: "aws-lambda" }>,
	host: HostedPorts,
	ctx: CdContext,
) {
	const { operationId, step, observe, application } = command;
	const { artifact, function: fn, version } = binding;
	const { operation, exposure, stateVersion: revision } = step;
	let action: LambdaReleaseStep;
	if (operation === "upload" || operation === "stage") {
		if (observe) return pending();
		action =
			artifact.kind === "zip" && application
				? { action: "upload", revision, artifact, bytes: application.entry }
				: artifact.kind === "image"
					? { action: "stage", revision, artifact }
					: wrong();
	} else if (operation === "deploy" || operation === "publish") {
		action = {
			action: observe ? "reconcile" : operation,
			revision,
			artifact,
			operationId,
		};
	} else if (version) {
		const percent = exposure.percent;
		if (percent !== 5 && percent !== 25 && percent !== 100) return wrong();
		action = observe
			? { action: "inspect", version, artifact }
			: operation === "restore"
				? { action: "restore", version, artifact, aliasRevision: revision }
				: {
						action: "shift",
						version,
						artifact,
						aliasRevision: revision,
						percent,
					};
	} else return wrong();
	const result = await executeLambdaRelease(fn, action, {
		region: fn.region,
		transport: host.http,
		nowMs: ctx.now,
		async resolveCredential(ref) {
			if (ref !== fn.credentialRef || !(await host.authorized()))
				return wrong();
			const { accessKeyId, secretAccessKey, sessionToken } =
				await host.credentials.resolve(ref, `cd-realize:${step.target.campId}`);
			if (!accessKeyId || !secretAccessKey) return wrong();
			return sessionToken
				? { accessKeyId, secretAccessKey, sessionToken }
				: { accessKeyId, secretAccessKey };
		},
	});
	if (result.state === "staged")
		return { remoteReceipt: result.revision, observedVersion: result.revision };
	if (result.state !== "succeeded") return pending();
	if (operation === "shift" || operation === "restore") {
		const { alias } = result;
		if (
			exposure.percent === 100
				? alias.version !== version || !!alias.split
				: alias.split?.version !== version ||
					alias.split?.percent !== exposure.percent
		)
			return pending();
		return { remoteReceipt: alias.revision, observedVersion: result.version };
	}
	return { remoteReceipt: result.version, observedVersion: result.version };
}
