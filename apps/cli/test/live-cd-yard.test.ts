import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { camp as defineCamp } from "@hobo/camps";
import {
	type CampId,
	CD_DEFAULTS,
	type FreightId,
	PromotionState,
	ReconcileStatus,
	type SetRecord,
} from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { freightIdentity } from "@hobo/cd-core/freight";
import { promotionIdFor, rollbackIdFor } from "@hobo/cd-core/promotion";
import { machineRunner, whichOnPath } from "@hobo/ci";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import { yard as defineYard } from "@hobo/yards/catalog";
import {
	defineStation,
	registerProviderYard,
} from "@hobo-labs/platform-sdk/orchestration";
import { KUBERNETES_DEPLOYMENT_PRODUCT_ID } from "@hobo-labs/platform-sdk/providers/kubernetes";
import { projectDeployment } from "@hobo-labs/platform-sdk/providers/prebuilt";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import {
	applicationKind,
	packageApplication,
	readApplication,
} from "../src/cd-application.js";
import {
	applicationGrant,
	applicationRealizer,
} from "../src/cd-application-target.js";
import { defaultModuleImporter } from "../src/cd-delivery-module.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { createCdOwnerSessions } from "../src/cd-release-session.js";
import { stageReleaseApplication } from "../src/cd-release-sources.js";
import {
	type CdRuntime,
	type CdRuntimeOptions,
	openCdRuntime,
} from "../src/cd-runtime.js";
import { campIdOf, loadTopologyFiles } from "../src/cd-topology.js";
import { discoverYardDeliveries } from "../src/cd-yard.js";
import { resolveYardBinding, yardArtifact } from "../src/cd-yard-release.js";
import type { YardRoute } from "../src/cd-yard-routes.js";
import { trailLabel } from "../src/cd-yard-trail.js";
import { type JsonObject, parseJsonObject } from "../src/json.js";
import {
	createOwnerStoreSessions,
	ownerChannelSignIn,
} from "../src/owner-store-session.js";
import { reviewedHost, reviewedTrial } from "./support/cd-reviewed-host.js";
import { readers, yardReaders } from "./support/yard-readback.js";

const operator = process.env.HOBO_CD_LIVE_YARD_TRIAL;
const identifier = z.string().min(1);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const file = identifier.refine(isAbsolute);
const endpoint = z.object({
	yard: identifier,
	environment: identifier,
	provider: identifier,
	productId: identifier,
	binding: identifier,
});
const imageFiles = z.object({
	manifest: file,
	config: file,
	markerDigest: digest,
});
const inventory = z.object({
	clusterHost: digest,
	engineHost: digest,
	engineKind: z.literal("bare-metal"),
	namespace: identifier,
	competing: digest,
	activeRevisions: z.int().nonnegative(),
	kubernetesWrites: z.int().nonnegative(),
	nativeWrites: z.int().nonnegative(),
	builds: z.literal(0),
	installs: z.literal(0),
	repackages: z.literal(0),
});
const observed = z.object({
	host: digest,
	physicalId: identifier,
	imageId: digest,
	manifestDigest: digest,
	servingUrl: z.url(),
	ready: z.literal(true),
	deployment: z
		.object({
			namespace: identifier,
			generation: z.int().positive(),
			observedGeneration: z.int().positive(),
			replicas: z.int().positive(),
			readyReplicas: z.int().positive(),
			updatedReplicas: z.int().positive(),
		})
		.optional(),
});
const commonTrial = z.object({
	readers,
	tenant: identifier,
	station: identifier,
	junction: identifier,
	bindle: identifier,
	topology: file,
	grants: file,
	kubernetes: endpoint.extend({
		productId: z.literal(KUBERNETES_DEPLOYMENT_PRODUCT_ID),
		namespace: identifier,
	}),
	native: endpoint,
	inventory: z.custom<() => Promise<JsonObject>>((v) => v instanceof Function),
	inspect: z.custom<(camp: CampId, physicalId: string) => Promise<JsonObject>>(
		(v) => v instanceof Function,
	),
	verifySignature: z.custom<(image: string) => Promise<boolean>>(
		(v) => v instanceof Function,
	),
	teardown: z.custom<() => Promise<void>>((v) => v instanceof Function),
});
const release = imageFiles.extend({ application: file });
const trialSchema = z.discriminatedUnion("consent", [
	commonTrial.extend({
		consent: z.literal("isolated-mixed-yard-promotion-and-rollback"),
		releases: z.tuple([release, release]),
	}),
	commonTrial.extend({
		consent: z.literal("isolated-reviewed-yard-promotion-and-rollback"),
		releases: z.tuple([imageFiles, imageFiles]),
		reviewed: reviewedHost,
	}),
]);
type Trial = z.infer<typeof trialSchema>;

function isFreight(value: string): value is FreightId {
	return !!parseDigest(value);
}

async function signed(
	trial: Trial,
	files: z.infer<typeof imageFiles>,
	app: Awaited<ReturnType<typeof readApplication>>,
) {
	expect(app.spec).toMatchObject({
		bindle: trial.bindle,
		kind: "oci",
		arch: "x64",
		platform: "linux",
	});
	const { image, artifactDigest } = yardArtifact(app);
	if (!image || (await trial.verifySignature(image)) !== true)
		throw new Error("Missing signed OCI release.");
	const proof = await imageProof(files);
	expect(proof.artifactDigest).toBe(artifactDigest);
	return { app, image, ...proof };
}

async function imageProof(files: z.infer<typeof imageFiles>) {
	const bytes = await readFile(files.manifest);
	const artifactDigest = sha256Digest(bytes);
	const { config } = z
		.object({ config: z.object({ digest }) })
		.parse(parseJsonObject(bytes.toString()));
	const metadata = await readFile(files.config);
	expect(sha256Digest(metadata)).toBe(config.digest);
	const platform = parseJsonObject(metadata.toString());
	expect(platform.os).toBe("linux");
	expect(platform.architecture).toBe("amd64");
	return {
		artifactDigest,
		configDigest: config.digest,
		markerDigest: files.markerDigest,
	};
}

async function record(runtime: CdRuntime, trial: Trial, index: 0 | 1) {
	if ("reviewed" in trial) {
		const { releaseId, memberKey } = trial.reviewed.inputs[index];
		const staged = await stageReleaseApplication(runtime, releaseId, memberKey);
		if (!staged.ok || !isFreight(staged.value.binding.freightId))
			throw new Error("Missing retained Freight.");
		const proof = await signed(
			trial,
			trial.releases[index],
			staged.value.application,
		);
		return { ...proof, freight: staged.value.binding.freightId };
	}
	const files = trial.releases[index];
	const { cd, ctx } = runtime;
	const manifest = await packageApplication(
		parseJsonObject(await readFile(files.application, "utf8")),
		files.application,
		cd,
		ctx,
	);
	const app = await readApplication(manifest, cd.artifacts);
	const proof = await signed(trial, files, app);
	const result = await cd.ingest.manifest({ manifest }, ctx);
	if (!result.ok) throw new Error("CD rejected the qualification package.");
	const { freightId } = freightIdentity(manifest);
	expect(result.value.freightId).toBe(freightId);
	return { ...proof, freight: freightId };
}
type Recorded = Awaited<ReturnType<typeof record>>;

function refusalBoundary(registration: YardRoute, blockProjection = false) {
	let attempts = 0;
	const stop = (): never => {
		attempts++;
		throw new Error("Forbidden provider access during refusal checks.");
	};
	const route: YardRoute = {
		yard: registration.yard,
		junction: registration.junction,
		members: registration.members,
		deliveries: registration.deliveries.map(
			({ mode, bindingKey, yard, productId, kinds }) => ({
				mode,
				bindingKey,
				yard,
				productId,
				kinds,
				projectionDigest: blockProjection ? stop : undefined,
				prepare: stop,
			}),
		),
	};
	return { route, stop, attempts: () => attempts };
}

async function verifyRefusals(
	trial: Trial,
	camp: CampId,
	registered: YardRoute,
	release: Recorded,
) {
	const { route, stop, attempts } = refusalBoundary(registered);
	const { delivery } = await applicationGrant(
		trial.grants,
		trial.tenant,
		camp,
		release.freight,
	);
	if (delivery.type !== "yard") throw new Error("A Yard grant is required.");
	const resolve = (candidate: YardRoute, app = release.app) =>
		resolveYardBinding(
			delivery,
			candidate,
			trial.station,
			app,
			release.freight,
			trial.tenant,
			camp,
			Date.now(),
		);
	const approved = await resolve(route);
	const wrong =
		delivery.yard === trial.native.yard ? trial.kubernetes : trial.native;
	await expect(
		resolveYardBinding(
			{ ...delivery, yard: wrong.yard, productId: wrong.productId },
			route,
			trial.station,
			release.app,
			release.freight,
			trial.tenant,
			camp,
			Date.now(),
		),
	).rejects.toThrow(/Station, Junction and Yard/);
	const otherKind = applicationKind.options.find(
		(kind) => !approved.delivery.kinds.includes(kind),
	);
	if (otherKind)
		await expect(
			resolve(route, {
				...release.app,
				spec: { ...release.app.spec, kind: otherKind },
			}),
		).rejects.toThrow(/reachable prebuilt product/);
	const mutable = Buffer.from("registry.invalid/qualification:latest");
	await expect(
		resolve(route, {
			...release.app,
			entry: mutable,
			files: new Map([[release.app.spec.entry, mutable]]),
		}),
	).rejects.toThrow(/immutable OCI image digest/);
	await expect(
		resolve({
			...route,
			members: route.members.filter((yard) => yard !== route.yard),
		}),
	).rejects.toThrow(/reachable prebuilt product/);
	await expect(
		resolve({
			...route,
			deliveries: [
				{
					...approved.delivery,
					bindingKey: `${approved.pin.binding}-unregistered`,
				},
			],
		}),
	).rejects.toThrow(/registered Yard binding/);
	if (delivery.productId === KUBERNETES_DEPLOYMENT_PRODUCT_ID) {
		const project = (names: string[]) =>
			projectDeployment(
				{
					name: "probe",
					namespace: trial.kubernetes.namespace,
					spec: {
						template: { spec: { containers: names.map((name) => ({ name })) } },
					},
				},
				release.image,
				approved.owner,
				release.freight,
				false,
			);
		expect(project(["app"]).name).toBeTruthy();
		expect(() => project(["app", "extra"])).toThrow(/single container/);
	}
	const local = registerProviderYard(
		defineYard("local-only", {
			provider: "bare-metal",
			componentHosts: ["local"],
			camps: [defineCamp("preview")],
		}),
		{ mappings: { web: { build: stop } }, providers: stop },
	);
	const station = defineStation("refusal", { yards: [local] });
	expect(() =>
		discoverYardDeliveries(station, [
			{
				yard: local,
				native: { credentialRef: "owner://REFUSAL", registry: stop },
			},
		]),
	).toThrow(/readable prebuilt provider/);
	expect(attempts()).toBe(0);
	return {
		phase: "binding-preflight",
		providerAttempts: attempts(),
		refused: [
			"non-container-host",
			"cross-yard-grant",
			"unregistered-binding",
			"disconnected-junction",
			"mutable-image",
			...(otherKind ? ["incompatible-kind"] : []),
			...(delivery.productId === KUBERNETES_DEPLOYMENT_PRODUCT_ID
				? ["second-container"]
				: []),
		],
	};
}

function guardedConductor(
	registered: YardRoute,
	camp: CampId,
	release: Recorded,
	file: string,
	station: string,
) {
	const { route, stop, attempts } = refusalBoundary(registered, true);
	let checked = false;
	const options: Pick<CdRuntimeOptions, "credentials" | "http" | "realizers"> =
		{
			http: stop,
			credentials: { resolve: stop },
			realizers: {
				conductor: (scope) =>
					applicationRealizer({
						file,
						station,
						scope,
						routes: new Map([[camp, route]]),
						http: stop,
						credentials: { resolve: stop },
						id(value) {
							if (value !== release.freight)
								throw new Error("Unexpected Freight.");
							checked = true;
							return release.freight;
						},
					}),
			},
		};
	return {
		file,
		options,
		verify() {
			expect(checked).toBe(true);
			expect(attempts()).toBe(0);
		},
	};
}

async function command(runtime: CdRuntime, args: string[], flags: JsonObject) {
	const result = await runCdDeploySubcommand(runtime.host, args, {
		...flags,
		format: "json",
	});
	if (!result.ok)
		throw new Error(`CD qualification command failed: ${result.code}`);
	return result.data;
}

async function checkServing(
	observer: ReturnType<typeof yardReaders>,
	trial: Trial,
	first: z.infer<typeof inventory>,
	camp: CampId,
	kube: boolean,
	physicalId: string,
	expected: Recorded,
) {
	const evidence = observed.parse(await trial.inspect(camp, physicalId));
	expect(evidence.host).toBe(kube ? first.clusterHost : first.engineHost);
	expect(evidence.physicalId === physicalId).toBe(true);
	expect(evidence.manifestDigest).toBe(expected.artifactDigest);
	const readback = kube
		? await observer.checkKubernetes(physicalId, expected)
		: await observer.checkNative(physicalId, expected);
	expect(readback.imageIds).toContain(evidence.imageId);
	if (kube) {
		const d = evidence.deployment;
		if (!d) throw new Error("Deployment readback missing.");
		expect(d.namespace).toBe(trial.kubernetes.namespace);
		expect(d.generation).toBe(d.observedGeneration);
		expect(d.readyReplicas).toBe(d.replicas);
		expect(d.updatedReplicas).toBe(d.replicas);
		expect(readback).toMatchObject({
			generation: d.generation,
			replicas: d.replicas,
		});
	} else expect(evidence.deployment).toBeUndefined();
	const servingUrlHash = await observer.checkMarker(
		kube ? "kubernetes" : "native",
		evidence.servingUrl,
		expected.markerDigest,
	);
	return {
		host: evidence.host,
		readback,
		servingUrlHash,
		imageId: evidence.imageId,
		markerDigest: expected.markerDigest,
		generation: evidence.deployment?.generation,
		readyReplicas: evidence.deployment?.readyReplicas,
	};
}

function redactedTrial(run: (step: (phase: string) => void) => Promise<void>) {
	return async () => {
		let phase = "configuration";
		try {
			await run((next) => {
				phase = next;
			});
		} catch {
			throw new Error(
				`Mixed-Yard qualification failed during ${phase}. Private diagnostics withheld.`,
			);
		}
	};
}

async function preflight(step: (phase: string) => void) {
	step(
		"enrollment (supply an absolute approved HOBO_CD_LIVE_YARD_TRIAL .mjs with two independent readers)",
	);
	if (!operator || !isAbsolute(operator) || !operator.endsWith(".mjs"))
		throw new Error("An absolute approved trial module path is required.");
	const trial = trialSchema.parse(
		(await defaultModuleImporter(operator)).trial,
	);
	const cwd = dirname(operator);
	const stage = campIdOf(trial.kubernetes.yard, trial.kubernetes.environment);
	const live = campIdOf(trial.native.yard, trial.native.environment);
	expect(trial.kubernetes.yard).not.toBe(trial.native.yard);
	expect(trial.kubernetes.provider).not.toBe(trial.native.provider);
	step(
		"prebuilt inputs (supply distinct Linux amd64 manifest, config and serving marker pairs)",
	);
	const a = await imageProof(trial.releases[0]);
	const b = await imageProof(trial.releases[1]);
	expect(a.artifactDigest).not.toBe(b.artifactDigest);
	expect(a.markerDigest).not.toBe(b.markerDigest);
	step("inventory (empty namespace and separate bare-metal host required)");
	const snapshot = async () => inventory.parse(await trial.inventory());
	const first = await snapshot();
	expect(first.activeRevisions).toBe(0);
	expect(first.namespace).toBe(trial.kubernetes.namespace);
	expect(first.clusterHost).not.toBe(first.engineHost);
	const audit = async () => {
		const counters = await snapshot();
		expect(counters.clusterHost).toBe(first.clusterHost);
		expect(counters.engineHost).toBe(first.engineHost);
		expect(counters.namespace).toBe(first.namespace);
		expect(counters.competing).toBe(first.competing);
		return counters;
	};
	step("owner session (sign in to the operator module owner store)");
	const sessions =
		"reviewed" in trial
			? createCdOwnerSessions({ cwd, env: {} })
			: createOwnerStoreSessions({
					signIn: ownerChannelSignIn({
						owner: {
							async openUrl() {
								throw new Error("An existing owner session is required.");
							},
							async captureSecret() {
								return undefined;
							},
							holds() {
								return false;
							},
						},
						deps: { runCommand: machineRunner(), which: whichOnPath },
					}),
				});
	onTestFinished(() => sessions.close());
	expect((await sessions.establish(cwd)).status).toBe("established");
	step(
		"registered topology (check both OCI Yard bindings and the connecting Junction)",
	);
	const topology = await loadTopologyFiles([trial.topology], {
		cwd,
		tenant: trial.tenant,
		stationId: trial.station,
	});
	const registered = (camp: CampId) => {
		const route = topology.ok && topology.routes?.get(camp);
		if (!route) throw new Error("Missing registered Yard route.");
		return route;
	};

	for (const target of [trial.kubernetes, trial.native]) {
		const route = registered(campIdOf(target.yard, target.environment));
		expect(route.junction).toBe(trial.junction);
		expect(route.yard.name).toBe(target.yard);
		const binding = route.yard.bindings.find(
			(row) =>
				row.productId === target.productId &&
				yardBindingRowKey(row) === target.binding,
		);
		expect(binding).toBeDefined();
		if (target === trial.kubernetes)
			expect(binding?.properties.prebuilt).toMatchObject({
				namespace: trial.kubernetes.namespace,
			});
		expect(route.yard.providerId).toBe(target.provider);
		expect(
			route.deliveries.some(
				(delivery) =>
					delivery.productId === target.productId &&
					(delivery.bindingKey === undefined ||
						delivery.bindingKey === target.binding) &&
					delivery.kinds.includes("oci"),
			),
		).toBe(true);
	}
	step(
		"Kubernetes reader (check the scoped owner entry, active namespace and namespace UID pin)",
	);
	const observer = yardReaders(
		trial.readers,
		trial.kubernetes.namespace,
		sessions.credentials(cwd),
	);
	await observer.checkNamespace();
	step(
		"native reader (check the scoped owner entry, Linux amd64 engine and engine ID pin)",
	);
	await observer.checkEngine();
	step("read-only inventory (check for concurrent writers)");
	expect(await audit()).toEqual(first);
	return {
		trial,
		cwd,
		stage,
		live,
		first,
		audit,
		sessions,
		registered,
		observer,
	};
}

it("runs a read-only mixed-Yard qualification preflight", async ({ skip }) => {
	if (operator === undefined)
		return skip(
			"Set HOBO_CD_LIVE_YARD_TRIAL to an absolute approved .mjs file.",
		);
	await redactedTrial(async (step) => {
		await preflight(step);
	})();
}, 60_000);

it.skipIf(operator === undefined)(
	"promotes signed OCI Freight across isolated Kubernetes and bare-metal Yards and rolls back",
	redactedTrial(async (step) => {
		const {
			trial,
			cwd,
			stage,
			live,
			first,
			audit,
			sessions,
			registered,
			observer,
		} = await preflight(step);
		const scratch = await mkdtemp(join(tmpdir(), "hobo-live-yard-"));
		onTestFinished(() => rm(scratch, { recursive: true, force: true }));
		const home = "reviewed" in trial ? trial.reviewed.home : scratch;
		const host =
			"reviewed" in trial
				? await reviewedTrial(
						trial,
						trial.reviewed,
						cwd,
						sessions.credentials(cwd),
					)
				: undefined;
		let providerWorkStarted = false;
		onTestFinished(
			redactedTrial(async (mark) => {
				mark("isolated teardown");
				try {
					await host?.stop();
				} finally {
					if (providerWorkStarted || host) await trial.teardown();
				}
				expect((await audit()).activeRevisions).toBe(0);
				const removed = await observer.checkRemoved();
				process.stdout.write(
					`${JSON.stringify({ phase: "isolated-teardown", removed, activeRevisions: 0 })}\n`,
				);
			}),
			90_000,
		);
		if (host) {
			step("authenticated source inspection and adoption");
			await host.adopt();
			expect(await audit()).toEqual(first);
		}
		const open = async (boundary?: ReturnType<typeof guardedConductor>) => {
			const result = await openCdRuntime({
				...host?.runtime,
				home,
				cwd,
				simulate: false,
				...(boundary
					? boundary.options
					: { credentials: sessions.credentials(cwd) }),
				topologyFiles: [trial.topology],
				env: {
					HOBO_TENANT: trial.tenant,
					HOBO_STATION: trial.station,
					HOBO_CD_APPLICATION_TARGETS: boundary?.file ?? trial.grants,
				},
			});
			if (!result.ok) throw new Error("Failed to open live Yard topology.");
			return result.value;
		};
		let runtime = await open();
		onTestFinished(() => runtime.close());
		step("signature, manifest and grant validation");
		const a = await record(runtime, trial, 0);
		const b = await record(runtime, trial, 1);
		expect(a.artifactDigest).not.toBe(b.artifactDigest);
		expect(a.markerDigest).not.toBe(b.markerDigest);
		for (const target of [trial.kubernetes, trial.native])
			for (const { freight } of [a, b]) {
				const grant = await applicationGrant(
					trial.grants,
					trial.tenant,
					campIdOf(target.yard, target.environment),
					freight,
				);
				expect(grant.bindle).toBe(trial.bindle);
				expect(grant.delivery).toMatchObject({
					type: "yard",
					station: trial.station,
					junction: trial.junction,
					yard: target.yard,
					productId: target.productId,
				});
			}
		for (const camp of [stage, live]) {
			const target = camp === stage ? "kubernetes" : "native";
			step(`${target} refusal checks`);
			const evidence = await verifyRefusals(trial, camp, registered(camp), a);
			const after = await audit();
			expect(after).toEqual(first);
			process.stdout.write(
				`${JSON.stringify({
					...evidence,
					target,
					observedAt: new Date().toISOString(),
					kubernetesWrites: after.kubernetesWrites - first.kubernetesWrites,
					nativeWrites: after.nativeWrites - first.nativeWrites,
				})}\n`,
			);
		}
		step("pipeline registration");
		const pipeline = "mixed-yard-qualification";
		const policy = {
			strategy: "ROLLOUT_STRATEGY_ALL_AT_ONCE",
			verification: {
				suites: [{ suite: "hobo:observed-revision" }],
				windowMs: "15000",
				requiredObservations: 3,
				failOnNoData: true,
			},
		};
		const file = join(scratch, "pipeline.json");
		if (!host) {
			await writeFile(
				file,
				JSON.stringify({
					schemaVersion: "hobo.cd.pipeline/v1",
					name: pipeline,
					bindle: trial.bindle,
					nodes: [
						{
							...policy,
							name: "kubernetes",
							campIds: [stage],
							fromSources: ["origin:manifest"],
						},
						{
							...policy,
							name: "native",
							campIds: [live],
							fromNodes: ["kubernetes"],
						},
					],
				}),
			);
			await command(runtime, ["pipeline", "apply"], { file });
		}
		let conductor = host ? undefined : runtime.conductor([stage, live]);
		const reopen = async (boundary?: ReturnType<typeof guardedConductor>) => {
			await runtime.close();
			runtime = await open(boundary);
			conductor = host ? undefined : runtime.conductor([stage, live]);
		};
		const refuseWrongGrant = async (camp: CampId, current: SetRecord) => {
			const before = await audit();
			const wrong = camp === stage ? trial.native : trial.kubernetes;
			const grants = join(scratch, "wrong-grant.json");
			await writeFile(
				grants,
				JSON.stringify([
					{
						tenant: trial.tenant,
						camp,
						bindle: trial.bindle,
						allowed: [current.freightId],
						delivery: {
							type: "yard",
							station: trial.station,
							junction: trial.junction,
							yard: wrong.yard,
							productId: wrong.productId,
						},
					},
				]),
				{ mode: 0o600 },
			);
			const boundary = guardedConductor(
				registered(camp),
				camp,
				a,
				grants,
				trial.station,
			);
			await reopen(boundary);
			if (!conductor) throw new Error("Direct trial required.");
			const refused = await conductor.reconcileOnce(camp, runtime.ctx);
			boundary.verify();
			expect(refused.status).toBe(ReconcileStatus.BLOCKED);
			expect(await runtime.host.readYardTrail?.(current)).toEqual([]);
			const after = await audit();
			expect(after).toEqual(before);
			await reopen();
			expect((await runtime.cd.desired.current(camp))?.setId).toBe(
				current.setId,
			);
			return (
				after.kubernetesWrites -
				before.kubernetesWrites +
				after.nativeWrites -
				before.nativeWrites
			);
		};
		const trailPin = async (set: SetRecord) => {
			const target = set.campId === stage ? trial.kubernetes : trial.native;
			const artifact = [a, b].find((entry) => entry.freight === set.freightId);
			const { plan } = await runtime.cd.desired.resolved(set);
			const [resource] = plan.resources;
			const { configurationDigest } = z
				.object({ configurationDigest: digest })
				.parse(resource?.realizationParameters?.yardBinding);
			if (!artifact || (set.campId !== stage && set.campId !== live))
				throw new Error("Unrecognized Trail endpoint.");
			const identity = {
				camp: set.campId,
				station: trial.station,
				junction: trial.junction,
				service: trial.bindle,
				yard: target.yard,
				binding: target.binding,
				productId: target.productId,
				provider: target.provider,
				configurationDigest,
				freight: set.freightId,
				artifactDigest: artifact.artifactDigest,
			};
			return Object.fromEntries(
				Object.entries(identity).map(([key, value]) => [
					key,
					trailLabel(value),
				]),
			);
		};
		const exercise = async (
			camp: CampId,
			expected: Recorded,
			source?: SetRecord,
			restore?: SetRecord,
		) => {
			const kube = camp === stage;
			const phase = `${kube ? "kubernetes" : "native"} ${restore ? "rollback" : "promotion"}`;
			step(phase);
			const { provider, productId, binding, yard } = kube
				? trial.kubernetes
				: trial.native;
			const previous = await runtime.cd.desired.current(camp);
			const before = await audit();
			const pin = {
				station: trial.station,
				junction: trial.junction,
				yard,
				provider,
				productId,
				binding,
				service: trial.bindle,
				freight: expected.freight,
				artifactDigest: expected.artifactDigest,
			};
			const review = await host?.review(
				camp,
				yard,
				expected === a ? 0 : 1,
				expected.freight,
				expected.app.spec.version,
				previous,
				source,
				restore,
			);
			if (review) {
				expect(await audit()).toEqual(before);
			} else if (restore)
				await command(runtime, ["rollback"], {
					camp,
					reason: "Restore the verified release",
					to: restore.setId,
				});
			else
				await command(runtime, ["promote", expected.freight], {
					camp,
					pipeline,
					node: kube ? "kubernetes" : "native",
					...(source && { "source-camp": source.campId }),
				});
			let interrupted = false;
			let wrongGrantWrites: number | undefined;
			let operationId: string | undefined;
			if (review) {
				providerWorkStarted = true;
				const receipt = await review.advance();
				operationId = receipt.evidenceRefs[1];
			}
			const { set, physicalId } = await vi.waitUntil(
				async () => {
					if (!review) {
						await runtime.cd.promotions.tick(runtime.ctx);
						await runtime.cd.rollouts.tick(runtime.ctx);
					}
					const current = await runtime.cd.desired.current(camp);
					if (!current || current.setId === previous?.setId) return false;
					expect(current.freightId).toBe(expected.freight);
					const { plan } = await runtime.cd.desired.resolved(current);
					expect(plan.resources).toMatchObject([
						{
							provider,
							productId,
							realizationParameters: {
								yardBinding: pin,
								...(source && {
									yardSource: {
										setId: source.setId,
										camp: stage,
										gateDecisionId: source.gateDecisionId,
									},
								}),
							},
						},
					]);
					if (
						!review &&
						expected === a &&
						!restore &&
						wrongGrantWrites === undefined
					) {
						step(`${phase} grant refusal`);
						wrongGrantWrites = await refuseWrongGrant(camp, current);
						step(phase);
					}
					const { cd, ctx } = runtime;
					providerWorkStarted = true;
					const report = conductor
						? await conductor.reconcileOnce(camp, ctx)
						: await cd.desired.status(camp);
					if (!report || report.setId !== current.setId) return false;
					if (
						report.status === ReconcileStatus.CONVERGING &&
						!interrupted &&
						kube &&
						expected === b
					) {
						const events = await runtime.host.readYardTrail?.(current);
						if (
							events?.length === 1 &&
							(await audit()).kubernetesWrites === before.kubernetesWrites + 1
						) {
							interrupted = true;
							if (host && review) {
								await host.restart();
								await review.replay();
							}
							await reopen();
							return false;
						}
					}
					if (report.status !== ReconcileStatus.CONVERGED) return false;
					if (!review) {
						await cd.inventory.tick(ctx);
						await cd.verification.tick(ctx);
						await cd.rollouts.tick(ctx);
						await cd.promotions.tick(ctx);
					}
					if (review) {
						const id = (restore ? rollbackIdFor : promotionIdFor)(
							ctx.tenant,
							review.plan.planDigest,
						);
						const delivery = await cd.promotions.get(id);
						const verified = restore
							? PromotionState.ROLLED_BACK
							: PromotionState.PROMOTED;
						if (delivery?.state !== verified) return false;
						expect(delivery.freightId).toBe(expected.freight);
						expect(delivery.gateDecisionId).toBe(current.gateDecisionId);
						if (!(await review.ready())) return false;
					} else {
						const [promotion] = await cd.promotions.list({ campId: camp });
						if (!restore && promotion?.state !== PromotionState.PROMOTED)
							return false;
					}
					const [resource] = report.resources;
					if (!resource?.physicalId || !resource.healthy)
						throw new Error("CD observed no healthy resource.");
					return { set: current, physicalId: resource.physicalId };
				},
				{
					timeout: 150_000 + (review ? CD_DEFAULTS.verificationWindowMs : 0),
					interval: review ? 10_000 : 2_000,
				},
			);
			if (!review && expected === a && !restore)
				expect(wrongGrantWrites).toBe(0);
			if (kube && expected === b) expect(interrupted).toBe(true);
			step(`${phase} readback and replay`);
			const from = source ?? previous;
			const common = {
				setId: set.setId,
				planHash: set.planHash,
				gateDecisionId: trailLabel(set.gateDecisionId),
			};
			const physicalIdHash = sha256Digest(Buffer.from(physicalId));
			const deployed = await audit();
			expect(deployed.kubernetesWrites - before.kubernetesWrites).toBe(
				kube && !restore ? 1 : 0,
			);
			expect(!kube && restore ? [0, 1] : [kube ? 0 : 1]).toContain(
				deployed.nativeWrites - before.nativeWrites,
			);
			const serving = await checkServing(
				observer,
				trial,
				first,
				camp,
				kube,
				physicalId,
				expected,
			);
			if (host && review) {
				await host.restart();
				await review.replay();
				expect(await review.ready()).toBe(true);
				await host.stop();
			}
			await reopen();
			const replay = await vi.waitUntil(
				async () => {
					const report = conductor
						? await conductor.reconcileOnce(camp, runtime.ctx)
						: await runtime.cd.desired.status(camp);
					return (
						report?.setId === set.setId &&
						report.status === ReconcileStatus.CONVERGED &&
						report
					);
				},
				{ timeout: 90_000, interval: 2_000 },
			);
			expect(replay.resources[0]?.physicalId === physicalId).toBe(true);
			const logs = await command(runtime, ["logs"], { camp, limit: "1" });
			expect(logs).toMatchObject({
				trails: [
					{
						setId: set.setId,
						events: [
							{
								type: "trail.Planned",
								data: {
									...common,
									to: await trailPin(set),
									from: from
										? {
												...(await trailPin(from)),
												setId: trailLabel(from.setId),
												gateDecisionId: trailLabel(from.gateDecisionId),
											}
										: null,
									...(restore && { origin: "ROLLBACK" }),
								},
							},
							{
								type: "trail.Validated",
								data: {
									...common,
									physicalIdHash,
									artifactDigest: expected.artifactDigest,
								},
							},
						],
					},
				],
			});
			expect(
				await checkServing(
					observer,
					trial,
					first,
					camp,
					kube,
					physicalId,
					expected,
				),
			).toEqual(serving);
			expect(await audit()).toEqual(deployed);
			process.stdout.write(
				`${JSON.stringify({
					observedAt: new Date().toISOString(),
					...common,
					setId: trailLabel(set.setId),
					target: kube ? "kubernetes" : "native",
					wrongGrantWrites,
					...(review && {
						review: review.plan,
						proposal: review.proposal,
						approval: review.approval,
						operationId,
					}),
					source: from && trailLabel(from.setId),
					kubernetesWrites: deployed.kubernetesWrites - before.kubernetesWrites,
					nativeWrites: deployed.nativeWrites - before.nativeWrites,
					physicalIdHash,
					...serving,
					manifest: expected.artifactDigest,
					config: expected.configDigest,
					freight: expected.freight,
				})}\n`,
			);
			return set;
		};
		expect(await audit()).toEqual(first);
		const stageA = await exercise(stage, a);
		const liveA = await exercise(live, a, stageA);
		const stageB = await exercise(stage, b);
		await exercise(live, b, stageB);
		await exercise(live, a, undefined, liveA);
		await exercise(stage, a, undefined, stageA);
	}),
	1_800_000 + 4 * CD_DEFAULTS.verificationWindowMs,
);
