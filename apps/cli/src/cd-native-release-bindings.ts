import type {
	CdContext,
	CredentialResolver,
	Digest,
	RealizeInput,
	ReconcilerLease,
} from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import type { ComposedContinuousDelivery } from "@hobo/cd-core/compose";
import { releaseId } from "@hobo/cd-core/freight";
import type { ReviewedPlan } from "@hobo/cd-core/promotion";
import {
	createReleaseOperations,
	type OperationRef,
} from "@hobo/cd-core/reconcile";
import type { HttpTransport } from "@hobo-labs/core";
import type { z } from "zod";
import type {
	AppleBuildBindings,
	AppleBuildTarget,
} from "./cd-apple-build-adoption.js";
import type { desktopTarget, updateTarget } from "./cd-desktop.js";
import type { MachineRelease } from "./cd-machine.js";
import {
	publishNative,
	publishPlayVersion,
	reconcileAppleBuild,
} from "./cd-native.js";
import { desktopInstallReceipt } from "./cd-native-install.js";
import {
	type NativeBinder,
	type NativeController,
	type NativeReadback,
	NativeRefusal,
	type NativeSchedule,
	type NativeStep,
	runNativeRelease,
} from "./cd-native-release-run.js";
import type {
	PlayBindings,
	PlayVersionTarget,
} from "./cd-play-version-adoption.js";
import {
	createPublishedUpdateAdapter,
	PublishedUpdateError,
	type PublishedUpdateHost,
	type PublishedUpdatePlan,
} from "./cd-published-update.js";
import type { DesktopFeedTrust } from "./cd-release-feed.js";
import { stageReleaseApplication } from "./cd-release-sources.js";
import {
	reconcileStoreExposure,
	type StoreExposure,
	type StoreExposureHost,
} from "./cd-store-exposure.js";
import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";
import { cloneAsJson } from "./json.js";

export type NativeDestination =
	| z.infer<typeof desktopTarget>
	| z.infer<typeof updateTarget>
	| Readonly<{ type: "testflight-build"; selection: AppleBuildTarget }>
	| PlayVersionTarget
	| Readonly<{ type: "expo"; selection: PublishedUpdatePlan }>
	| Readonly<{ type: "public-store"; selection: StoreExposure }>;

export function nativeConfigurationDigest(destination: NativeDestination) {
	return sha256Digest(Buffer.from(canonicalJson(cloneAsJson(destination))));
}

export type NativeReleaseHost = Readonly<{
	authority: Omit<NativeController, "store" | "tenant">;
	destination(step: NativeStep, ctx: CdContext): Promise<NativeDestination>;
	read(
		step: NativeStep,
		operationId: Digest,
		ctx: CdContext,
	): Promise<NativeReadback | undefined>;
	schedule?(
		input: RealizeInput,
		ctx: CdContext,
	): Promise<NativeSchedule | undefined>;
	apple?: Omit<AppleBuildBindings, "perform">;
	play?: Pick<PlayBindings, "authorize" | "verifySignedAab">;
	publicStore?: Pick<
		StoreExposureHost,
		"capabilities" | "authorize" | "publicEnabled"
	>;
}>;

type Runtime = Readonly<{
	cd: ComposedContinuousDelivery;
	credentials: CredentialResolver;
	http: HttpTransport;
	releaseRetention?: Parameters<
		typeof stageReleaseApplication
	>[0]["releaseRetention"];
	desktopTrust?: DesktopFeedTrust | undefined;
	publishedUpdates?: PublishedUpdateHost | undefined;
}>;

function refuse(reason: NativeRefusal["reason"]): never {
	throw new NativeRefusal(reason);
}

function nested(
	authority: NativeController,
	step: NativeStep,
	plan: ReviewedPlan,
	lease: ReconcilerLease,
	ctx: CdContext,
) {
	const valid = async () =>
		!ctx.signal?.aborted &&
		ctx.now() < plan.expiresAt &&
		(await authority.holds(lease, step, ctx)) &&
		(await authority.current(plan, ctx)) &&
		(await authority.dispatch(
			{
				plan,
				stepId: step.stepId,
				targetId: step.targetId,
				operation: step.operation,
				costMinor: step.costMinor,
				action: "execute",
			},
			ctx,
		));
	const journal = createReleaseOperations(authority.store, {
		tenant: ctx.tenant,
		holds: (l) => authority.holds(l, step, ctx),
		authorize: valid,
	});
	const perform: PlayBindings["perform"] = (request, _lease, provider) =>
		journal.perform(
			{
				...request,
				plan,
				stepId: step.stepId,
				targetId: step.targetId,
				action: `native-${request.action}`,
			},
			lease,
			provider,
			ctx,
		);
	return { valid, perform };
}

export function reviewNativeDestination(
	destination: NativeDestination,
	step: NativeStep,
	type: string,
	revision: string | undefined,
) {
	const { target, operation } = step;
	if (nativeConfigurationDigest(destination) !== step.configDigest)
		return refuse("STALE_PLAN");
	if (destination.type === "public-store") {
		const s = destination.selection;
		if (
			target.environment !== "production" ||
			!revision ||
			s.action !== operation ||
			s.targetId !== step.targetId ||
			s.stepId !== step.stepId ||
			s.target.account !== target.account ||
			s.target.app !== target.project ||
			s.target.build !== revision ||
			type !== (s.target.store === "apple" ? "ios" : "android")
		)
			refuse("WRONG_TARGET");
		return;
	}
	if (target.environment !== "candidate") refuse("WRONG_TARGET");
	switch (destination.type) {
		case "desktop-update":
		case "desktop-feed":
			if (
				type !== "desktop" ||
				destination.policy?.channel !== target.resourceId ||
				operation !==
					(destination.type === "desktop-feed" ? "publish" : "install") ||
				revision
			)
				refuse("WRONG_TARGET");
			return;
		case "testflight-build": {
			const s = destination.selection;
			if (
				type !== "ios" ||
				s.issuerId !== target.account ||
				s.appId !== target.project ||
				s.internalGroup !== target.resourceId ||
				(s.mode === "upload"
					? operation !== "upload" || !!revision
					: !["adopt", "assign"].includes(operation) || s.buildId !== revision)
			)
				refuse("WRONG_TARGET");
			return;
		}
		case "google-play":
			if (
				type !== "android" ||
				destination.account !== target.account ||
				destination.packageName !== target.project ||
				destination.track !== target.resourceId ||
				revision ||
				!["assign", "adopt", "upload"].includes(operation) ||
				destination.allowUpload !== (operation === "upload")
			)
				refuse("WRONG_TARGET");
			return;
		case "expo": {
			const s = destination.selection;
			if (
				type !== "expo" ||
				s.accountId !== target.account ||
				s.current.projectId !== target.project ||
				s.current.channel !== target.resourceId ||
				s.selected.groupId !== revision ||
				!["promote", "restore"].includes(operation) ||
				s.compatibilityDigest !== step.compatibilityDigest
			)
				refuse("WRONG_TARGET");
			return;
		}
		default:
			refuse("UNSUPPORTED");
	}
}
export function createNativeBinder(
	runtime: Runtime,
	host: NativeReleaseHost,
	authority: NativeController,
): NativeBinder {
	return async (step, plan, ctx) => {
		const { cd } = runtime;
		const view = await cd.releases.get(plan.releaseId, ctx);
		const member = view?.release?.members.find((m) => m.key === step.memberKey);
		if (
			!view?.release ||
			!member?.subject.case ||
			releaseId(view.release) !== plan.releaseId ||
			view.release.app !== plan.app ||
			step.target.app !== plan.app ||
			!(await cd.releases.isEligible(plan.releaseId, ctx))
		)
			refuse("REVOKED");
		const scoped =
			member.subject.case === "revision" ? member.subject.value : undefined;
		if (
			scoped &&
			(scoped.account !== step.target.account ||
				scoped.provider !== step.target.provider ||
				scoped.project !== step.target.project)
		)
			refuse("WRONG_TARGET");
		const destination = structuredClone(await host.destination(step, ctx));
		reviewNativeDestination(destination, step, member.type, scoped?.id);
		if (
			destination.type === "desktop-update" &&
			!runtime.desktopTrust?.installation
		)
			refuse("UNSUPPORTED");
		if (destination.type === "expo" && !runtime.publishedUpdates?.control)
			refuse("UNSUPPORTED");
		if (destination.type === "public-store" && !host.publicStore?.publicEnabled)
			refuse("APPROVAL_REQUIRED");
		if (destination.type === "testflight-build" && !host.apple)
			refuse("APPROVAL_REQUIRED");
		if (destination.type === "google-play" && !host.play)
			refuse("APPROVAL_REQUIRED");
		const content =
			member.subject.case === "content"
				? await stageReleaseApplication(
						{
							cd,
							ctx,
							...(runtime.releaseRetention
								? { releaseRetention: runtime.releaseRetention }
								: undefined),
						},
						plan.releaseId,
						step.memberKey,
					)
				: undefined;
		if (
			content &&
			(!content.ok ||
				content.value.application.spec.kind !== member.type ||
				!step.evidenceDigests.length ||
				!content.value.binding.evidenceRefs.some((e) =>
					step.evidenceDigests.some((d) => d === e),
				))
		)
			refuse("INSUFFICIENT_EVIDENCE");
		const live = async () =>
			!ctx.signal?.aborted &&
			(await cd.releases.isEligible(plan.releaseId, ctx)) &&
			(await authority.current(plan, ctx));
		const send = async (ref: OperationRef, lease: ReconcilerLease) => {
			const { perform, valid } = nested(authority, step, plan, lease, ctx);
			async function guard() {
				if (!(await live()) || !(await valid())) refuse("REVOKED");
			}
			await guard();
			const credentials: CredentialResolver = {
				async resolve(key, scope) {
					if (!key.startsWith("owner://")) refuse("APPROVAL_REQUIRED");
					await guard();
					const value = await runtime.credentials.resolve(key, scope);
					await guard();
					return value;
				},
			};
			const http: HttpTransport = async (request) => {
				await guard();
				return runtime.http(request);
			};
			const { campId: camp, environment } = step.target;
			const signal = ctx.signal ?? new AbortController().signal;
			const { store } = authority;
			const receipt = (state: string) =>
				sha256Digest(
					Buffer.from(
						JSON.stringify([
							ref.operationId,
							ref.requestDigest,
							step.targetId,
							state,
						]),
					),
				);
			const mutationJournal = createDurableHostingMutationJournal({
				store,
				tenantId: ctx.tenant,
				actor: ctx.principal,
				fenceToken: ref.fence,
				nowMs: ctx.now,
			});
			const transport = {
				credentials,
				http,
				camp,
				environment,
				mutationJournal,
			};
			if (destination.type === "expo") {
				if (!runtime.publishedUpdates?.control) refuse("UNSUPPORTED");
				try {
					const adapter = createPublishedUpdateAdapter(
						runtime.publishedUpdates,
						credentials,
						store,
						ctx.tenant,
					).operation(destination.selection);
					return await adapter.send(
						{ ...ref, requestDigest: adapter.requestDigest },
						ctx,
					);
				} catch (error) {
					refuse(
						error instanceof PublishedUpdateError
							? error.code
							: "UNKNOWN_OUTCOME",
					);
				}
			}
			if (destination.type === "public-store") {
				if (!host.publicStore?.publicEnabled) refuse("APPROVAL_REQUIRED");
				const result = await reconcileStoreExposure(destination.selection, {
					...host.publicStore,
					store,
					http,
					credentials,
					ctx,
					lease,
					plan,
					perform,
				});
				if (result.state === "blocked") refuse(result.reason);
				if (result.state === "uncertain") refuse("UNKNOWN_OUTCOME");
				return result.fingerprint;
			}
			if (destination.type === "testflight-build") {
				if (!host.apple) refuse("APPROVAL_REQUIRED");
				const result = await reconcileAppleBuild(
					destination.selection,
					{
						...host.apple,
						...transport,
						tenant: ctx.tenant,
						now: ctx.now,
						write: true,
						signal,
						perform: async (op, provider) => {
							const result = await perform(
								{ ...op, plan, targetId: step.targetId, stepId: step.stepId },
								lease,
								provider,
								ctx,
							);
							if (!result.ok) return { ok: false };
							const { status } = result.value;
							if (
								status !== "accepted" &&
								status !== "cancelled" &&
								status !== "uncertain" &&
								status !== "running"
							)
								return { ok: false };
							return { ok: true, value: { status } };
						},
					},
					content?.ok ? content.value.application.entry : undefined,
				);
				if (result.state === "blocked")
					refuse(
						result.reason === "AMBIGUOUS" ||
							result.reason === "INCOMPLETE_EVIDENCE"
							? "INSUFFICIENT_EVIDENCE"
							: result.reason === "COMPLIANCE_REQUIRED"
								? "APPROVAL_REQUIRED"
								: result.reason,
					);
				if (result.state === "uncertain") refuse("UNKNOWN_OUTCOME");
				if (result.state === "pending" && result.reason === "THROTTLED")
					refuse("THROTTLED");
				return receipt(result.state);
			}
			if (!content?.ok) refuse("INSUFFICIENT_EVIDENCE");
			const release: MachineRelease = {
				app: content.value.application,
				owner: JSON.stringify([ctx.tenant, camp, plan.app]),
				freight: content.value.binding.freightId,
				fence: ref.fence,
				signal,
				write: true,
			};
			if (destination.type === "google-play") {
				if (!host.play) refuse("APPROVAL_REQUIRED");
				const result = await publishPlayVersion(destination, release, {
					...transport,
					...host.play,
					plan,
					ctx,
					perform,
					lease,
				});
				if (result === "uncertain") refuse("UNKNOWN_OUTCOME");
				if (result === "blocked") refuse("INSUFFICIENT_EVIDENCE");
				return receipt(result);
			}
			const desktopTrust = runtime.desktopTrust;
			if (!desktopTrust || desktopTrust.tenant !== ctx.tenant)
				refuse("UNTRUSTED_PUBLISHER");
			if (destination.type === "desktop-update") {
				if (
					environment !== "candidate" ||
					mutationJournal.persistence !== "durable-cas"
				)
					refuse("APPROVAL_REQUIRED");
				return desktopInstallReceipt(
					destination,
					release,
					desktopTrust,
					ref,
					step.targetId,
					guard,
				);
			}
			const ready = await publishNative(destination, release, {
				...transport,
				desktopTrust,
			});
			return receipt(ready ? "available" : "pending");
		};
		return {
			send,
			async read(id) {
				if (!(await live())) refuse("REVOKED");
				return host.read(step, id, ctx);
			},
		};
	};
}

export function bindNativeRelease(runtime: Runtime, host: NativeReleaseHost) {
	const { tenant, store } = runtime.cd.scope.base;
	const authority: NativeController = {
		store,
		tenant,
		current: (plan, ctx) => host.authority.current(plan, ctx),
		dispatch: (request, ctx) => host.authority.dispatch(request, ctx),
		inspect: (step, ctx) => host.authority.inspect(step, ctx),
		holds: (lease, step, ctx) => host.authority.holds(lease, step, ctx),
		lease: (step, ctx) => host.authority.lease(step, ctx),
	};
	const bind = createNativeBinder(runtime, host, authority);
	return (schedule: NativeSchedule, ctx: CdContext) =>
		runNativeRelease(authority, bind, schedule, ctx);
}

export function bindAppleObservation(
	apple: NonNullable<NativeReleaseHost["apple"]>,
) {
	return async (): Promise<AppleBuildBindings> => ({
		identity: apple.identity,
		verifyIpa: (target, bytes) => apple.verifyIpa(target, bytes),
		perform: async () => ({ ok: false }),
	});
}

export function bindNativeTarget(runtime: Runtime, host: NativeReleaseHost) {
	const run = bindNativeRelease(runtime, host);
	return async (
		destination: NativeDestination,
		input: RealizeInput,
		ctx: CdContext,
	) => {
		const schedule = await host.schedule?.(input, ctx);
		const step = schedule?.plan.assignments[0];
		if (
			schedule?.plan.assignments.length !== 1 ||
			!step ||
			step.target.campId !== input.campId ||
			nativeConfigurationDigest(destination) !== step.configDigest
		)
			refuse("STALE_PLAN");
		const release = await runtime.cd.releases.get(schedule.plan.releaseId, ctx);
		const binding = release?.bindings.find(
			(item) => item.key === step.memberKey,
		);
		if (!binding || binding.freightId !== input.desired.freightId)
			refuse("WRONG_TARGET");
		const result = await run(schedule, ctx);
		if (!result.ok || result.value.state === "blocked")
			refuse("APPROVAL_REQUIRED");
		return result.value.state === "succeeded";
	};
}
