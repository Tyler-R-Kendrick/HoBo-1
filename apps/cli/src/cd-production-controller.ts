import { isDeepStrictEqual } from "node:util";
import type { CredentialResolver } from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { freightIdentity, releaseId } from "@hobo/cd-core/freight";
import { planIdentity } from "@hobo/cd-core/promotion";
import {
	clusterProfileInventory,
	parseClusterProfileImport,
} from "@hobo/cd-kube-fleet";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import { createBoundedFetchTransport } from "@hobo-labs/core";
import {
	createReviewedDelivery,
	type DeliveryActions,
	type ReviewedDeliveryPorts,
} from "@hobo-labs/platform-sdk/operators";
import {
	checkHostedRestore,
	checkSignedNativeProof,
} from "./_generated/cue/controller/parse.js";
import type { ManagedRelease } from "./_generated/cue/controller/types.js";
import { appleBuildTarget } from "./cd-apple-build-adoption.js";
import { desktopTarget } from "./cd-desktop.js";
import {
	nativeConfigurationDigest,
	reviewNativeDestination,
} from "./cd-native-release-bindings.js";
import type { CdReleaseOperators } from "./cd-operators.js";
import { playVersionTarget } from "./cd-play-version-adoption.js";
import {
	activeProductionGrant,
	parseProductionGrants,
} from "./cd-production-authority.js";
import {
	enrollYard,
	reviewYard,
	yardDestination,
	yardHead,
	yardProvider,
} from "./cd-production-yard.js";

import { graphPolicy, orderedReleaseInputs } from "./cd-release-graph.js";
import type { HostedBinding } from "./cd-release-host-adapters.js";
import {
	hostedConfigurationDigest,
	readHostedReceipt,
} from "./cd-release-hosts.js";
import { stageReleaseApplication } from "./cd-release-sources.js";
import type { CdRuntime, CdRuntimeOptions } from "./cd-runtime.js";
import { readControllerRegistration } from "./cd-yard-profile.js";
import { isJsonObject } from "./json.js";
import { OwnerCredentialUnavailable } from "./owner-store-session.js";
import { createTrustRootVerifier, SIGNATURE_PREFIX } from "./trust-root.js";

export type ProductionProposalInventory = NonNullable<
	ReviewedDeliveryPorts["inventory"]
>;
export type ProductionController = Pick<
	CdReleaseOperators,
	"reprice" | "cutover" | "details"
> &
	Readonly<{
		app: string;
		runtime: Pick<
			CdRuntimeOptions,
			| "yardEnrollment"
			| "hostedRelease"
			| "nativeRelease"
			| "publishedUpdates"
			| "releaseContent"
			| "desktopTrust"
		>;
		credentialRefs?: readonly string[];
		awsCredentialRef?: string;
		awsCredentialScope?: string;
		bind(runtime: CdRuntime): DeliveryActions;
	}>;
type Backend = Pick<
	CdRuntime,
	| "cd"
	| "releaseRetention"
	| "config"
	| "ctx"
	| "store"
	| "nativeRelease"
	| "hostedRelease"
	| "productionYard"
	| "conductor"
>;

function unavailable(): never {
	throw new Error("Release authority unavailable");
}
function digest(value: string) {
	return parseDigest(value) ?? unavailable();
}
function recoverySelection({
	target,
	selectionJson,
	revision,
	predecessorId,
	stateVersion,
}: ManagedRelease) {
	if (selectionJson === undefined) return;
	if (
		(target.provider !== "netlify" && target.provider !== "vercel") ||
		target.environment !== "production" ||
		predecessorId === "none" ||
		revision === predecessorId ||
		stateVersion !== predecessorId
	)
		return unavailable();
	const selected = checkHostedRestore(
		parseBudgetPolicyDocumentJson(selectionJson),
	);
	if (
		!selected.ok ||
		selected.value.priorOperationId === selected.value.currentOperationId
	)
		return unavailable();
	return selected.value;
}
function destination(input: ManagedRelease) {
	const { target, memberKey, credentialRef, deployId, selectionJson } = input;
	if (
		/^owner:\/\/HOBO_CD_(?:OPERATOR|RELEASE|SVID|SOURCE)/iu.test(credentialRef)
	)
		return unavailable();
	if (
		!!input.lambda !== (target.provider === "aws-lambda") ||
		!!input.worker !== (target.provider === "cloudflare") ||
		!!input.cluster !== (target.provider === "kubernetes")
	)
		return unavailable();
	if (target.provider === "google-play" || target.provider === "desktop") {
		if (
			target.environment !== "candidate" ||
			deployId ||
			!selectionJson ||
			!input.signedProof
		)
			return unavailable();
		const raw = parseBudgetPolicyDocumentJson(selectionJson);
		if (target.provider === "google-play") {
			const native = playVersionTarget.parse(raw);
			if (
				native.allowUpload ||
				native.account !== target.account ||
				native.packageName !== target.project ||
				native.track !== target.resourceId ||
				String(native.versionCode) !== input.revision ||
				native.credentialRef !== credentialRef
			)
				return unavailable();
			return {
				native,
				configDigest: nativeConfigurationDigest(native),
				operation: "assign" as const,
				type: "android" as const,
				subject: "content" as const,
			};
		}
		const native = desktopTarget.parse(raw);
		if (
			!native.policy ||
			native.policy.channel !== target.resourceId ||
			native.credentialRef !== credentialRef ||
			native.signTool ||
			native.policy.additionalRefs.length ||
			native.policy.rotation ||
			native.policy.threshold !== 1 ||
			native.policy.additionalKeys.length
		)
			return unavailable();
		return {
			native,
			configDigest: nativeConfigurationDigest(native),
			operation: "publish" as const,
			type: "desktop" as const,
			subject: "content" as const,
		};
	}
	if (input.signedProof) return unavailable();
	if (target.provider === "yard") return { ...yardDestination(input) };
	if (target.provider === "apple") {
		if (target.environment !== "candidate" || deployId || !selectionJson)
			return unavailable();
		const selection = appleBuildTarget.parse(
			parseBudgetPolicyDocumentJson(selectionJson),
		);
		if (
			selection.mode === "upload" ||
			selection.credentialRef !== credentialRef ||
			selection.buildId !== input.revision
		)
			return unavailable();
		const native = { type: "testflight-build" as const, selection };
		return {
			native,
			configDigest: nativeConfigurationDigest(native),
			operation: "assign" as const,
			type: "ios" as const,
			subject: "revision" as const,
		};
	}
	if (target.provider === "kubernetes" && input.cluster) {
		if (
			!selectionJson ||
			deployId ||
			target.environment !== "production" ||
			input.os !== "linux"
		)
			return unavailable();
		const wire = parseBudgetPolicyDocumentJson(selectionJson);
		if (!isJsonObject(wire)) return unavailable();
		const inventory = parseClusterProfileImport(wire);
		const { profileRef, ...config } = input.cluster;
		if (
			!/^owner:\/\/[A-Za-z0-9_-]{1,128}$/u.test(inventory.hub.credentialRef) ||
			/^owner:\/\/HOBO_CD_(?:OPERATOR|RELEASE|SVID|SOURCE)/iu.test(
				inventory.hub.credentialRef,
			) ||
			inventory.hub.credentialRef === credentialRef ||
			inventory.provider !== "kubernetes" ||
			config.previousImage === config.image ||
			![config.image, config.previousImage].every((image) =>
				/@sha256:[a-f0-9]{64}$/u.test(image),
			)
		)
			return unavailable();
		const change = {
			...config,
			campId: target.campId,
			clusterUid: target.account,
			namespace: target.project,
			uid: target.resourceId,
			resourceVersion: input.stateVersion,
		};
		const hosted: HostedBinding = {
			target,
			memberKey,
			provider: "kubernetes",
			change,
		};
		return {
			hosted,
			inventory,
			profileRef,
			assignmentPolicy: [selectionJson, profileRef],
			configDigest: hostedConfigurationDigest(hosted),
			operation: "deploy" as const,
			type: "oci" as const,
			subject: "content" as const,
		};
	}
	const hostedRestore = recoverySelection(input);
	const common = { target, memberKey, credentialRef };
	if (target.provider === "netlify") {
		if (
			(target.environment === "production") !== !!deployId ||
			(deployId && deployId !== input.revision)
		)
			return unavailable();
		const hosted: HostedBinding = {
			...common,
			provider: "netlify",
			alias: target.resourceId,
			...(deployId ? { deployId } : undefined),
		};
		return {
			hosted,
			configDigest: hostedConfigurationDigest(hosted),
			...(hostedRestore && { hostedRestore }),
			operation: hostedRestore
				? ("restore" as const)
				: deployId
					? ("publish" as const)
					: ("stage" as const),
			type: "static" as const,
			subject: "content" as const,
		};
	}
	if (deployId || target.environment !== "production") return unavailable();
	if (target.provider === "cloudflare" && input.worker) {
		const { previous, candidate } = input.worker;
		if (
			candidate.versionId !== input.revision ||
			previous.versionId !== input.predecessorId ||
			previous.versionId === candidate.versionId ||
			previous.bindingsDigest !== candidate.bindingsDigest ||
			target.project !== target.resourceId
		)
			return unavailable();
		const worker = { accountId: target.account, scriptName: target.resourceId };
		const hosted: HostedBinding = {
			...common,
			provider: "cloudflare",
			previous: { ...worker, ...previous },
			candidate: { ...worker, ...candidate },
		};
		return {
			hosted,
			configDigest: hostedConfigurationDigest(hosted),
			operation: "shift" as const,
			type: "worker" as const,
			subject: "revision" as const,
		};
	}
	if (target.provider === "aws-lambda" && input.lambda) {
		const { imageUri, runtime, handler, digest: sum, ...limits } = input.lambda;
		if (
			input.os !== "linux" ||
			input.arch !== (limits.architecture === "arm64" ? "arm64" : "x64") ||
			!/^([1-9][0-9]*)$/u.test(input.revision) ||
			input.predecessorId === input.revision
		)
			return unavailable();
		const artifact =
			imageUri?.endsWith(`@${sum}`) && !runtime && !handler
				? { kind: "image" as const, digest: sum, imageUri }
				: !imageUri && runtime && handler
					? { kind: "zip" as const, digest: sum, runtime, handler }
					: unavailable();
		const hosted: HostedBinding = {
			target,
			memberKey,
			provider: "aws-lambda",
			version: input.revision,
			artifact,
			function: {
				...limits,
				credentialRef,
				account: target.account,
				region: target.project,
				name: target.resourceId,
				currency: input.currency,
				costCeilingMinor: input.ceilingMinor,
				estimatedCostMinor: input.costMinor,
			},
		};
		return {
			hosted,
			configDigest: hostedConfigurationDigest(hosted),
			operation: "shift" as const,
			type: imageUri ? ("oci" as const) : ("lambda" as const),
			subject: "content" as const,
		};
	}
	if (target.provider !== "vercel") return unavailable();
	const hosted: HostedBinding = {
		...common,
		provider: "vercel",
		domains: [target.resourceId],
	};
	return {
		hosted,
		configDigest: hostedConfigurationDigest(hosted),
		...(hostedRestore && { hostedRestore }),
		operation: hostedRestore ? ("restore" as const) : ("promote" as const),
		type: "staged" as const,
		subject: "revision" as const,
	};
}

export async function openProductionController(
	home: string,
	tenant: string,
	credentials: CredentialResolver,
	inventory?: ProductionProposalInventory,
): Promise<ProductionController | undefined> {
	async function read() {
		const token = (
			await credentials.resolve(
				"owner://HOBO_CD_RELEASE_CONTROLLER",
				"cd-controller",
			)
		).token;
		if (!token || Buffer.byteLength(token) > 1048576) return unavailable();
		const parsed = await readControllerRegistration(home, tenant, token);
		if (parsed.tenant !== tenant) return unavailable();
		return orderedReleaseInputs(parsed);
	}
	const initialRows = await read().catch((error) => {
		if (
			error instanceof OwnerCredentialUnavailable &&
			error.reason === "not-in-store"
		)
			return;
		return unavailable();
	});
	if (!initialRows) return;
	const targets = initialRows.map((input) => ({
		input,
		provider: destination(input),
	}));
	const app = initialRows[0]?.target.app ?? unavailable();
	const yards = initialRows.filter((t) => t.target.provider === "yard");
	if (
		yards.some((t) => yardDestination(t).yard.restoreSetId) &&
		(yards.length !== targets.length ||
			yards.some((t) => !yardDestination(t).yard.restoreSetId))
	)
		return unavailable();
	const enrollment = yards.length ? enrollYard(home, yards) : undefined;
	await enrollment?.verify();
	const refs = new Set(initialRows.map((row) => row.credentialRef));
	if (
		targets.some(
			(t) =>
				t.provider.inventory &&
				refs.has(t.provider.inventory.hub.credentialRef),
		)
	)
		return unavailable();
	const apple = targets.find(
		(t) => t.provider.native?.type === "testflight-build",
	);
	const desktop = targets.find(
		(t) => t.provider.native?.type === "desktop-feed",
	);
	const aws = targets.find(
		(t) => t.input.target.provider === "aws-lambda",
	)?.input;
	const hasPlay = targets.some(
		(t) => t.provider.native?.type === "google-play",
	);
	const hasHosted = targets.some((t) => t.provider.hosted);
	const hasNative = targets.some((t) => t.provider.native);
	const hasCluster = targets.some((t) => t.provider.inventory);

	async function proof(input: ManagedRelease, now: number) {
		const attestation = input.signedProof ?? unavailable();
		const envelope = checkSignedNativeProof(
			parseBudgetPolicyDocumentJson(attestation.payload),
		);
		if (!envelope.ok) return unavailable();
		const p = envelope.value;
		const provider = destination(input);
		const target = provider.native;
		if (
			!target ||
			p.tenant !== tenant ||
			p.releaseId !== input.releaseId ||
			p.memberKey !== input.memberKey ||
			p.credentialRef !== input.credentialRef ||
			p.configuration !== provider.configDigest ||
			p.sourceEvidence !== input.sourceEvidence ||
			p.verifiedAt > now ||
			p.expiresAt <= now ||
			p.expiresAt < input.expiresAt
		)
			return unavailable();
		if (
			target.type === "google-play" &&
			(p.platformSigner !== target.uploadCertificate ||
				p.payload !== target.payload)
		)
			return unavailable();
		if (
			target.type === "desktop-feed" &&
			target.policy?.platformSigner !== p.platformSigner
		)
			return unavailable();
		const publicKeyPem = (
			await credentials.resolve(
				"owner://HOBO_CD_RELEASE_PRODUCER_KEY",
				"cd-release-proof",
			)
		).token;
		if (
			!publicKeyPem?.startsWith("-----BEGIN PUBLIC KEY-----") ||
			publicKeyPem.length > 512
		)
			return unavailable();
		const verifier = createTrustRootVerifier([
			{ id: "native-publisher", publicKeyPem },
		]);
		const evidenceDigest = planIdentity(["hobo.native-proof/v1", p]);
		if (
			verifier.verify({
				providerId: input.target.provider,
				productDefinitionId: "hobo.native-proof/v1",
				signature: SIGNATURE_PREFIX + attestation.signature,
				evidenceDigest,
			}) !== "valid"
		)
			return unavailable();
		return { p, evidenceDigest };
	}
	for (const row of initialRows)
		if (row.signedProof) await proof(row, Date.now());
	let host: Backend | undefined;
	const backend = () => host ?? unavailable();

	const delivery = createReviewedDelivery<
		ManagedRelease,
		ReturnType<typeof destination>,
		Awaited<ReturnType<typeof reviewYard>>
	>({
		tenant,
		initial: initialRows,
		graph: graphPolicy,
		read,
		destination,
		...(inventory ? { inventory } : undefined),
		async granted(scope, app, actor, role, now) {
			const token = (
				await credentials.resolve(
					"owner://HOBO_CD_OPERATOR_HOST",
					"cd-operator",
				)
			).token;
			const grants = token && parseProductionGrants(token, scope)?.grants;
			return (
				!!grants &&
				grants.some(
					(g) =>
						g.role === role &&
						g.actor === actor.id &&
						g.apps.includes(app) &&
						activeProductionGrant(g, now),
				)
			);
		},
		async verify(row, initial, ctx) {
			if (
				(initial.cluster &&
					(initial.selectionJson !== row.selectionJson ||
						initial.cluster.profileRef !== row.cluster?.profileRef)) ||
				((initial.target.provider === "apple" ||
					initial.target.provider === "yard" ||
					initial.target.provider === "vercel" ||
					initial.target.provider === "netlify") &&
					row.selectionJson !== initial.selectionJson)
			)
				return unavailable();
			if (row.signedProof) await proof(row, ctx.now());
		},
		async hostedReceipt(operationId, ctx) {
			ctx.signal?.throwIfAborted();
			if (ctx.tenant !== tenant) return unavailable();
			const selected = targets.find(
				({ provider }) =>
					"hostedRestore" in provider &&
					(provider.hostedRestore?.priorOperationId === operationId ||
						provider.hostedRestore?.currentOperationId === operationId),
			);
			const binding = selected?.provider.hosted;
			if (binding?.provider !== "vercel" && binding?.provider !== "netlify")
				return unavailable();
			const receipt = await readHostedReceipt(
				{ tenant, store: backend().store },
				operationId,
			);
			if (!receipt) return;
			const expected = hostedConfigurationDigest(
				binding.provider === "netlify"
					? { ...binding, deployId: receipt.observedVersion }
					: binding,
			);
			if (receipt.requestDigest !== expected) return unavailable();
			return receipt;
		},
		validate(input, provider, step) {
			if (provider.native)
				reviewNativeDestination(
					provider.native,
					step,
					provider.type,
					provider.subject === "revision" ? input.revision : undefined,
				);
		},
		async verifyNormalized(release, key, manifest) {
			const staged = await stageReleaseApplication(
				backend(),
				releaseId(release),
				key,
			);
			if (!staged.ok) return false;
			return (
				freightIdentity(manifest).freightId === staged.value.binding.freightId
			);
		},

		...(enrollment
			? {
					yard: {
						review: (input, ctx) =>
							reviewYard(backend(), input, yardDestination(input), ctx),
						head: (view, key, ctx) => yardHead(backend(), view, key, ctx),
						provider: (view, key, operation, recheck) =>
							yardProvider(backend(), view, key, operation, recheck),
					},
				}
			: undefined),
	});
	const { authority: ports, running, current, select, report } = delivery;
	const runtime: ProductionController["runtime"] = {
		...(enrollment && { yardEnrollment: enrollment }),
		...(hasNative
			? {
					...(desktop
						? {
								desktopTrust: {
									tenant,
									now: Date.now,
									async read(claim) {
										const input =
											(await read())?.find(
												(row) => row.stepId === desktop.input.stepId,
											) ?? unavailable();
										const { p } = await proof(input, Date.now());
										if (
											claim.signal.aborted ||
											claim.tenant !== tenant ||
											claim.release.digest !== p.payload ||
											claim.release.platformSigner !== p.platformSigner ||
											claim.release.app !== input.target.app ||
											claim.owner !==
												JSON.stringify([
													tenant,
													input.target.campId,
													input.target.app,
												])
										)
											return unavailable();
										const staged = await stageReleaseApplication(
											backend(),
											input.releaseId,
											input.memberKey,
										);
										if (
											!staged.ok ||
											sha256Digest(staged.value.application.entry) !== p.payload
										)
											return unavailable();
										return {
											tenant,
											platformSigner: p.platformSigner,
											revoked: false,
											revokedKeys: [],
											assurance: {
												level: "producer-verified",
												digest: p.payload,
												verifiedAt: p.verifiedAt,
												expiresAt: p.expiresAt,
												provenance: { signerIdentity: p.signerIdentity },
											},
											retention: { digest: p.payload, digests: [p.payload] },
										};
									},
								},
							}
						: undefined),
					nativeRelease: {
						authority: ports,
						async destination(step, ctx) {
							return (
								(await running(step, ctx)).provider.native ?? unavailable()
							);
						},
						async read(step, id, ctx) {
							const r = await running(step, ctx);
							const observation = r.input.observation;
							const health = report(r);
							if (
								!observation ||
								observation.operationId !== id ||
								id !== r.operationId ||
								observation.revision !== r.policy.revision
							)
								return;
							return {
								tenant,
								targetId: step.targetId,
								operationId: id,
								requestDigest: step.configDigest,
								revision: observation.revision,
								observedAt: observation.observedAt,
								evidenceDigest: digest(observation.evidenceDigest),
								state: observation.state ?? "available",
								health,
							};
						},
						...(hasPlay
							? {
									play: {
										async authorize(selection, ctx) {
											const graph = await current(ctx);
											const r = select(
												graph,
												graph.nodes.find(
													(n) => n.provider.native?.type === "google-play",
												)?.step.stepId ?? unavailable(),
											);
											return (
												isDeepStrictEqual(r.provider.native, selection) &&
												!!(await running(r.step, ctx))
											);
										},
										async verifySignedAab(bytes, ctx) {
											const graph = await current(ctx);
											const r = select(
												graph,
												graph.nodes.find(
													(n) => n.provider.native?.type === "google-play",
												)?.step.stepId ?? unavailable(),
											);
											const t = r.provider.native;
											if (t?.type !== "google-play") return;
											const { p, evidenceDigest } = await proof(
												r.input,
												ctx.now(),
											);
											if (sha256Digest(bytes) !== p.payload) return;
											return {
												level: "producer-verified",
												digest: digest(p.payload),
												evidenceDigest,
												expiresAt: p.expiresAt,
												packageName: t.packageName,
												versionCode: t.versionCode,
												uploadCertificate: digest(t.uploadCertificate),
											};
										},
									},
								}
							: undefined),
						...(apple?.provider.native?.type === "testflight-build"
							? {
									apple: {
										identity: {
											tenant,
											camp: apple.input.target.campId,
											issuerId: apple.provider.native.selection.issuerId,
											teamId: apple.provider.native.selection.teamId,
											appId: apple.provider.native.selection.appId,
											credentialRef: apple.input.credentialRef,
										},
										async verifyIpa() {
											return undefined;
										},
									},
								}
							: undefined),
					},
				}
			: undefined),
		...(hasHosted
			? {
					hostedRelease: {
						fetchImpl: globalThis.fetch,
						...(hasCluster
							? {
									profiles: {
										async access(camp, ctx) {
											const graph = await current(ctx);
											const r = select(
												graph,
												graph.nodes.find(
													(n) =>
														n.input.cluster && n.step.target.campId === camp,
												)?.step.stepId ?? unavailable(),
											);
											if (
												!r.provider.inventory ||
												r.step.target.campId !== camp ||
												!r.provider.profileRef ||
												!r.input.cluster
											)
												return unavailable();
											await running(r.step, ctx);
											const hub = r.provider.inventory.hub;
											const inventory = clusterProfileInventory({
												config: r.provider.inventory,
												http: createBoundedFetchTransport({
													fetchImpl: globalThis.fetch,
												}),
												now: ctx.now,
												credentials: {
													async resolve(ref, scope) {
														ctx.signal?.throwIfAborted();
														if (ref === hub.credentialRef)
															return credentials.resolve(ref, scope);
														if (ref !== r.provider.profileRef)
															return unavailable();
														return credentials.resolve(
															r.input.credentialRef,
															scope,
														);
													},
												},
											});
											await inventory.list();
											const result = await inventory.access(camp, ctx);
											if (result.server !== r.input.cluster.server)
												return unavailable();
											await running(r.step, ctx);
											return result;
										},
									},
								}
							: undefined),
						async binding(step, ctx) {
							return (
								(await running(step, ctx)).provider.hosted ?? unavailable()
							);
						},
						async authorized(request, operation, _observe, ctx) {
							return delivery.authorizeProvider(request, operation, ctx);
						},
						async reservedMinor(step, ctx) {
							return (await running(step, ctx)).input.quote.reservedMinor;
						},
						async probe(receipt, _http, ctx) {
							const node = (await current(ctx)).nodes.find(
								(n) => n.operationId === receipt.operationId,
							);
							return node && node.policy.revision === receipt.observedVersion
								? report(node)
								: [];
						},
					},
				}
			: undefined),
	};
	function bind(instance: CdRuntime): DeliveryActions {
		if (
			host ||
			instance.ctx.tenant !== tenant ||
			instance.config.tenant !== tenant ||
			instance.config.simulate ||
			instance.productionYard?.enrollment !== enrollment ||
			instance.cd.scope.base.store !== instance.store
		)
			return unavailable();
		host = instance;

		return delivery.bind(instance);
	}
	return {
		app,
		runtime,
		bind,
		credentialRefs: [
			...new Set(
				targets
					.filter((t) => !t.input.cluster)
					.map((t) => t.input.credentialRef),
			),
		],
		...(aws
			? {
					awsCredentialRef: aws.credentialRef,
					awsCredentialScope: `cd-realize:${aws.target.campId}`,
				}
			: undefined),
		get cutover() {
			return delivery.cutover;
		},
		reprice: delivery.reprice,
		details: delivery.details,
	};
}
