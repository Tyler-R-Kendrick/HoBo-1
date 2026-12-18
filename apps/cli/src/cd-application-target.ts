import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	CampManagement,
	type CampTopology,
	type CdContext,
	type CredentialResolver,
	type FreightId,
	type RealizeInput,
	type Realizer,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
} from "@hobo/cd-core";
import type { ComposedContinuousDelivery } from "@hobo/cd-core/compose";
import { freightIdentity } from "@hobo/cd-core/freight";
import type { HttpTransport } from "@hobo-labs/core";
import { z } from "zod";
import type {
	AppleBuildBindings,
	AppleBuildTarget,
} from "./cd-apple-build-adoption.js";
import {
	APPLICATION_PORT,
	APPLICATION_PROVIDER,
	readApplication,
} from "./cd-application.js";
import { applicationServices } from "./cd-application-services.js";
import { hostedTarget, publishHosted } from "./cd-hosted-application.js";
import {
	installMachine,
	type MachineRelease,
	machineTarget,
} from "./cd-machine.js";
import { distributionTarget, publishNative } from "./cd-native.js";
import type { bindNativeTarget } from "./cd-native-release-bindings.js";
import type { PlayBindings } from "./cd-play-version-adoption.js";
import type { DesktopFeedTrust } from "./cd-release-feed.js";
import {
	prepareYardRelease,
	publishToYard,
	yardTarget,
} from "./cd-yard-release.js";
import type { YardRoute } from "./cd-yard-routes.js";
import { checkYardCapacity } from "./cd-yard-selection.js";
import { restoreYardTraffic } from "./cd-yard-traffic.js";
import { hasYardValidation, yardTrail } from "./cd-yard-trail.js";
import { createDurableHostingMutationJournal } from "./hosting-mutation-journal.js";
import { isJsonString, parseJsonValue } from "./json.js";

const destinations = z
	.array(
		z.strictObject({
			tenant: z.string().min(1),
			camp: z.string().min(1),
			bindle: z.string().min(1),
			allowed: z.array(z.string().regex(/^sha256:[0-9a-f]{64}$/u)).min(1),
			delivery: z.union([
				machineTarget,
				hostedTarget,
				distributionTarget,
				yardTarget,
			]),
		}),
	)
	.min(1);
export async function applicationGrant(
	file: string,
	tenant: string,
	campId: string,
	freightId: string,
) {
	if (!isAbsolute(file))
		throw new Error("Application grants require an absolute path.");
	return parseApplicationGrant(
		await readFile(file, "utf8"),
		tenant,
		campId,
		freightId,
	);
}

export function parseApplicationGrant(
	content: string,
	tenant: string,
	campId: string,
	freightId: string,
) {
	const targets = destinations
		.parse(parseJsonValue(content))
		.filter((d) => d.camp === campId && d.tenant === tenant);
	const [target] = targets;
	if (!target || targets.length !== 1 || !target.allowed.includes(freightId))
		throw new Error("Missing unique application grant.");
	return target;
}
type Destination = z.infer<typeof destinations>[number];
export type PlayContext = (
	input: RealizeInput,
	ctx: CdContext,
) => Promise<Omit<PlayBindings, "ctx" | "mutationJournal">>;
type Host = Readonly<{
	nativeTarget?: ReturnType<typeof bindNativeTarget>;
	appleContext?: (
		target: AppleBuildTarget,
		release: MachineRelease,
		ctx: CdContext,
		input: RealizeInput,
	) => Promise<AppleBuildBindings>;
	file: string;
	station: string;
	routes: ReadonlyMap<string, YardRoute> | undefined;
	authorize?: (camp: string, freight: string, plan: string) => Promise<void>;
	desktopTrust?: DesktopFeedTrust;
	scope: ComposedContinuousDelivery["scope"];
	credentials: CredentialResolver;
	http: HttpTransport;
	id: (value: string) => FreightId;
	playContext?: PlayContext | undefined;
}>;

async function deliver(
	target: Destination,
	release: MachineRelease,
	host: Host,
	ctx: CdContext,
	input: RealizeInput,
	camp: CampTopology,
) {
	const route = host.routes?.get(input.campId);
	if (Boolean(route) !== (target.delivery.type === "yard"))
		throw new Error("Unbound application route.");
	if (target.delivery.type === "machine")
		return installMachine(target.delivery, release);
	const destination = target.delivery;
	if (release.write && distributionTarget.safeParse(destination).success) {
		if (!host.nativeTarget || camp.envType !== "candidate")
			throw new Error("A reviewed native release plan is required.");
		if (
			destination.type === "desktop-feed" ||
			destination.type === "desktop-update" ||
			destination.type === "testflight-build"
		)
			return host.nativeTarget(destination, input, ctx);
		if (destination.type === "google-play" && destination.review) {
			const { review, ...base } = destination;
			return host.nativeTarget({ ...base, ...review }, input, ctx);
		}
		throw new Error("Unsupported native distribution target.");
	}
	const play =
		target.delivery.type === "google-play" && target.delivery.review
			? await host.playContext?.(input, ctx)
			: undefined;
	const binding = {
		...(host.desktopTrust?.tenant === ctx.tenant
			? { desktopTrust: host.desktopTrust }
			: undefined),
		camp: input.campId,
		environment: camp.envType,
		http: host.http,
		credentials: host.credentials,
		mutationJournal: createDurableHostingMutationJournal({
			store: host.scope.base.store,
			tenantId: ctx.tenant,
			actor: ctx.principal,
			fenceToken: input.fence,
			nowMs: ctx.now,
		}),
		play: play ? { ...play, ctx } : undefined,
	};
	if (target.delivery.type === "yard") {
		if (!route) throw new Error("Missing configured Yard.");
		const authorize = host.authorize;
		const check = authorize
			? () =>
					authorize(
						input.campId,
						input.desired.freightId,
						input.desired.planHash,
					)
			: undefined;
		await check?.();
		const services = applicationServices(release.app);
		const { resources, dependencyOrder } = input.resolved.plan;
		if (
			services.length !== resources.length ||
			services.length !== dependencyOrder.length ||
			(target.delivery.products &&
				target.delivery.products.length !== services.length)
		)
			throw new Error("Incomplete Bindle plan.");
		const operations = [];
		for (const [i, app] of services.entries()) {
			const name = app.resource ?? "application";
			const resource = resources.find((r) => r.name === name);
			if (
				!resource ||
				dependencyOrder[i] !== name ||
				JSON.stringify(resource.deps) !==
					JSON.stringify(app.spec.dependsOn ?? [])
			)
				throw new Error("Service graph differs from the approved plan.");
			const prepared = await prepareYardRelease(
				target.delivery,
				{ ...release, app },
				{
					route,
					camp,
					input,
					tenant: ctx.tenant,
					station: host.station,
					http: host.http,
					credentials: host.credentials,
					now: ctx.now,
					journal: binding.mutationJournal,
					...(check && { authorize: check }),
					hasValidation: (id) =>
						hasYardValidation(host.scope.base, input.desired, id, name),
					startTrail: (pin) =>
						yardTrail(host.scope.base, host.scope.desired, ctx, input, pin),
				},
			);
			operations.push({ name, prepared });
		}
		checkYardCapacity(operations.map(({ prepared }) => prepared.pin));
		const observed = [];
		const identities = new Set<string>();
		for (const { name, prepared } of operations) {
			const physicalId = await publishToYard(prepared);
			if (!physicalId) return;
			const identity = JSON.stringify([prepared.pin.provider, physicalId]);
			if (identities.has(identity))
				throw new Error("Two services claim the same target.");
			identities.add(identity);
			observed.push({
				resource: name,
				physicalId,
				healthy: true,
				kind: "application",
			});
		}
		if (route.traffic) await check?.();
		if (camp.management === CampManagement.MANAGED)
			await restoreYardTraffic(
				host.scope,
				route,
				input.desired,
				ctx,
				input.signal,
				release.write,
				check,
			);
		return observed;
	}
	if (target.delivery.type === "testflight-build") {
		if (!host.appleContext)
			throw new Error("Missing TestFlight release authority.");
		const appleBuild = await host.appleContext(
			target.delivery.selection,
			release,
			ctx,
			input,
		);
		return publishNative(target.delivery, release, {
			...binding,
			appleBuild: { ...appleBuild, tenant: ctx.tenant, now: ctx.now },
		});
	}
	if (
		target.delivery.type === "testflight" ||
		target.delivery.type === "google-play" ||
		target.delivery.type === "desktop-update" ||
		target.delivery.type === "desktop-feed"
	)
		return publishNative(target.delivery, release, binding);
	return publishHosted(target.delivery, release, binding);
}

export function applicationRealizer(host: Host, fallback?: Realizer): Realizer {
	const { scope } = host;
	async function pass(
		input: RealizeInput,
		ctx: CdContext,
		action: "observe" | "converge",
	) {
		const { campId, desired, signal } = input;
		const response = (
			status: ReconcileStatus,
			observations = [
				{
					kind: "application",
					resource: "application",
					physicalId: desired.freightId,
					healthy: true,
				},
			],
		) =>
			create(ReconcileObservationRecordSchema, {
				campId,
				setId: desired.setId,
				reconcilerId: input.reconcilerId,
				fenceToken: String(input.fence),
				observedAt: new Date(ctx.now()).toISOString(),
				status,
				resources: status === ReconcileStatus.CONVERGED ? observations : [],
				reasons:
					status === ReconcileStatus.BLOCKED
						? [
								{
									code: "catalog-binding-invalid",
									message:
										"Application target, release verification or activation failed.",
									remediation:
										"Check the private application binding, retained bytes and target health.",
								},
							]
						: [],
			});
		const blocked = () => response(ReconcileStatus.BLOCKED);
		try {
			const camp = await scope.topology.camp(campId);
			if (
				!camp ||
				ctx.tenant !== scope.base.tenant ||
				input.resolved.tenant !== ctx.tenant ||
				desired.campId !== campId ||
				input.resolved.campId !== campId
			)
				return blocked();
			if (camp.provider !== APPLICATION_PROVIDER && !host.routes?.has(campId)) {
				if (
					!fallback ||
					input.resolved.plan.resources.some(
						(resource) =>
							resource.realizationParameters?.yardBinding !== undefined ||
							resource.provider === APPLICATION_PROVIDER ||
							resource.productId === APPLICATION_PORT,
					)
				)
					return blocked();
				return fallback[action](input, ctx);
			}
			const { resources } = input.resolved.plan;
			if (host.routes?.has(campId)) {
				if (
					!resources.length ||
					resources.some((r) => !r.realizationParameters?.yardBinding)
				)
					return blocked();
			} else {
				const [single] = resources;
				if (
					resources.length !== 1 ||
					single?.name !== "application" ||
					(single.productId !== undefined &&
						single.productId !== APPLICATION_PORT) ||
					single.provider !== APPLICATION_PROVIDER
				)
					return blocked();
			}
			const target = await applicationGrant(
				host.file,
				ctx.tenant,
				campId,
				desired.freightId,
			);
			const id = host.id(desired.freightId);
			const record = await scope.freight.get(id);
			if (
				!record?.manifest ||
				record.manifest.bindle !== target.bindle ||
				freightIdentity(record.manifest).freightId !== id ||
				!(await scope.freight.isUsable(id))
			)
				return blocked();
			const app = await readApplication(record.manifest, scope.artifacts);
			if (
				(app.spec.services || app.spec.requirement || app.spec.migrationId) &&
				target.delivery.type !== "yard"
			)
				return blocked();
			signal.throwIfAborted();
			const release = {
				app,
				owner: JSON.stringify([ctx.tenant, campId, target.bindle]),
				freight: id,
				fence: input.fence,
				signal,
				write:
					action === "converge" && camp.management === CampManagement.MANAGED,
			};
			const installedOnly =
				target.delivery.type === "machine" && !target.delivery.service;
			const ready = await deliver(target, release, host, ctx, input, camp);
			return response(
				ready ? ReconcileStatus.CONVERGED : ReconcileStatus.CONVERGING,
				Array.isArray(ready)
					? ready
					: [
							{
								kind: installedOnly ? "installed" : "application",
								resource: "application",
								physicalId: isJsonString(ready) ? ready : desired.freightId,
								healthy: !installedOnly,
							},
						],
			);
		} catch {
			return blocked();
		}
	}
	return {
		converge: (input, ctx) => pass(input, ctx, "converge"),
		observe: (input, ctx) => pass(input, ctx, "observe"),
	};
}
