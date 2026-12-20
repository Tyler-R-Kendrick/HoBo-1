import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, fromJson } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	AssemblyRule,
	CampClaimRecordSchema,
	CampConditionType,
	type CampId,
	type CdContext,
	ConditionStatus,
	DeltaRecordSchema,
	FanoutStrategy,
	type FeedResponse,
	type FreightId,
	FreightManifestRecordSchema,
	FreightOrigin,
	PromotionState,
	ReconcileObservationRecordSchema,
	type ReconcilerId,
	ReconcilerMode,
	ReconcileStatus,
	ResourceObservationSchema,
	RolloutStrategy,
	SetOrigin,
	TaintEffect,
} from "@hobo/cd-core";
import {
	agentKeyFromJwk,
	generateReconcilerKeys,
	inProcessDeliveryFleet,
	reconcilerEnrollment,
} from "@hobo/cd-core/agent";
import { diffResolvedSets } from "@hobo/cd-core/sets";
import { definitionDigest, SOURCE_LABEL } from "@hobo/cd-core/sources";
import {
	parseRunnerHosts,
	RUNNER_IMAGE_SOURCE,
	RUNNER_RELEASE_ARTIFACTS,
	runnerFleetDelivery,
	runnerFleetTopology,
	runnerHostRealizationParameters,
} from "@hobo/ci-gh-actions";
import {
	runnerFleetRail,
	workerHostFiles,
} from "@hobo/ci-gh-actions/runner-host";
import type {
	HttpTransport,
	JsonObject,
	JsonValue,
	TransportRequest,
} from "@hobo/core";
import { parseTenantId } from "@hobo/core";
import {
	ApprovalMode,
	CoordinationMode,
	CredentialRequestSchema,
	FleetRecordSchema,
	parseFleetId,
	type VerifiedToken,
} from "@hobo/fleet-core";
import { mintDpopProof } from "@hobo/fleet-core/keys";
import { createTestAuthority } from "@hobo/fleet-core/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import { agentRealizer } from "../src/cd-agent.js";
import {
	CD_RUNNER_HOST_ENV,
	ingestRunnerHostHealth,
	RUNNER_HOST_UNREADY_TAINT,
} from "../src/cd-agent-runner-host.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import {
	FakeRunnerHost,
	SupervisedRunnerHost,
} from "../src/cd-runner-host-testing.js";
import { agentReconciler, openCdRuntime } from "../src/cd-runtime.js";
import { openCdStore } from "../src/cd-store.js";
import { isJsonArray, isJsonObject } from "../src/json.js";
import { startTlsWorld } from "./evals/support/tls-world.js";
import {
	digestOf,
	imageAt,
	runnerHostResolvedSet,
} from "./fixtures/runner-host-fake.js";
import { slow } from "./support/slow.js";

const PACKAGE = join(import.meta.dirname, "..");
const REPO = join(PACKAGE, "..", "..");
const BIN = join(PACKAGE, "dist", "bin", "hobo.js");
const MODULE = join(
	REPO,
	"packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts",
);
const AGENT_STOP_BACKSTOP_MS = slow(60_000);
const BOX = "hobo-ci-runners/box" as CampId;
const FLEET = "hobo-ci-runner-fleet";
const MANIFESTS = new Map(
	["previous", "target", "broken"].map((release) => {
		const body = JSON.stringify({
			schemaVersion: 2,
			mediaType: "application/vnd.oci.image.manifest.v1+json",
			annotations: { "org.opencontainers.image.version": release },
		});
		return [release, body] as const;
	}),
);
const imageOf = (release: string) =>
	imageAt(
		createHash("sha256")
			.update(MANIFESTS.get(release) ?? "")
			.digest("hex"),
	);
const PREVIOUS = imageOf("previous");
const TARGET = imageOf("target");
const BROKEN = imageOf("broken");

const registry: HttpTransport = async (request) => {
	for (const body of MANIFESTS.values()) {
		const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
		if (
			request.url ===
			`https://ghcr.io/v2/hobo-labs/hobo/hobo-ci-worker/manifests/${digest}`
		)
			return {
				status: 200,
				headers: {
					"content-type": "application/vnd.oci.image.manifest.v1+json",
					"docker-content-digest": digest,
				},
				body,
			};
	}
	return { status: 404, headers: {}, body: "" };
};
const AGENT_CONFIG = {
	hostId: "box",
	hostKind: "box-worker",
	credentialRef: "owner://HOBO_CI_GHCR_READ_TOKEN",
};

async function stationFeed() {
	let reached = () => {};
	let contacted = false;
	const firstRequest = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const world = await startTlsWorld({
		"station.invalid": (_request, response) => {
			contacted = true;
			reached();
			response.writeHead(503).end();
		},
	});
	return {
		firstRequest,
		contacted: () => contacted,
		env: {
			HTTPS_PROXY: world.proxyUrl,
			HTTP_PROXY: world.proxyUrl,
			NO_PROXY: "",
			NODE_EXTRA_CA_CERTS: world.caBundle,
		},
		close: () => world.close(),
	};
}

async function freshDir(
	onFinished: typeof onTestFinished = onTestFinished,
): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "cd-runner-fleet-"));
	onFinished(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

type AgentKeys = Readonly<{ privateJwk: JsonObject; publicJwk: JsonObject }>;

function agentKeys(): AgentKeys {
	const { privateKey, publicKey } = generateKeyPairSync("ec", {
		namedCurve: "P-256",
	});
	const privateJwk = privateKey.export({ format: "jwk" }) as JsonObject;
	const publicJwk = publicKey.export({ format: "jwk" }) as JsonObject;
	return { privateJwk, publicJwk };
}

const FLEET_ORIGIN = "https://authority.fleet.test";
const RUNNER_FLEET = parseFleetId("hobo");
const FLEET_TENANT = parseTenantId("test");

async function runnerFleetAuthority(now: () => number) {
	const composed = await createTestAuthority(now);
	const station: VerifiedToken = {
		kind: "person",
		principal: { kind: "service", id: "cd-station" },
		tenant: FLEET_TENANT,
		tags: ["fleet-admin"],
		jkt: "cd-station",
		expiresAtMs: Number.MAX_SAFE_INTEGER,
	};
	const defined = await composed.authority.defineFleet(
		create(FleetRecordSchema, {
			fleetId: RUNNER_FLEET,
			tenant: FLEET_TENANT,
			owner: "service:cd-station",
			coordination: CoordinationMode.MANY_ACTIVE,
			policy: { approval: ApprovalMode.SINGLE },
		}),
		station,
	);
	if (!defined.ok) throw new Error(`defineFleet: ${defined.error.message}`);
	return inProcessDeliveryFleet({
		authority: composed.authority,
		tenant: FLEET_TENANT,
		fleet: RUNNER_FLEET,
		origin: FLEET_ORIGIN,
		station,
	});
}

type RunnerFleet = Awaited<ReturnType<typeof runnerFleetAuthority>>;

async function agentEnrollment(token: string, nowMs: number) {
	const keys = generateReconcilerKeys();
	const built = await reconcilerEnrollment({
		keys,
		token,
		tenant: FLEET_TENANT,
		fleet: RUNNER_FLEET,
		origin: FLEET_ORIGIN,
		nowMs,
		agentVersion: "1.0.0",
	});
	return { keys, built };
}

function memberCredential(
	fleet: RunnerFleet,
	signJwk: JsonObject,
	memberId: string,
	now: () => number,
): () => Promise<string> {
	const sign = agentKeyFromJwk(signJwk);
	const url = `${FLEET_ORIGIN}/v1/fleet/members/${memberId}/credentials`;
	let generation = 0;
	let svid = "";
	let expiresAtMs = 0;
	return async () => {
		if (svid !== "" && now() < expiresAtMs - 300_000) return svid;
		const proof = await mintDpopProof(sign.signer, sign.publicJwk, {
			htm: "POST",
			htu: url,
			nowMs: now(),
		});
		const issued = await fleet.forward(proof).credentials({
			memberId,
			request: create(CredentialRequestSchema, {
				generation,
				refreshNonce: randomBytes(16),
				agentVersion: "1.0.0",
			}),
		});
		if (!issued.ok) throw new Error(`credentials: ${issued.error.message}`);
		generation = issued.value.generation;
		svid = issued.value.svid;
		expiresAtMs = Date.parse(issued.value.svidExpiresAt);
		return svid;
	};
}

type Envelope = Readonly<{
	ok: boolean;
	code?: string;
	message?: string;
	data?: JsonObject;
}>;

function deploy(
	home: string,
	argv: readonly string[],
	env: Readonly<Record<string, string>> = {},
): Promise<Envelope> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[BIN, "deploy", ...argv, "--cwd", home, "--json"],
			{
				cwd: REPO,
				env: {
					PATH: process.env.PATH ?? "",
					HOME: home,
					HOBO_HOME: home,
					TMPDIR: home,
					NODE_NO_WARNINGS: "1",
					HOBO_CD_TOPOLOGY: MODULE,
					...env,
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("close", () => {
			try {
				resolve(JSON.parse(stdout) as Envelope);
			} catch {
				reject(new Error(`no JSON envelope: ${stdout}\n${stderr}`));
			}
		});
	});
}

function runAgentFor(
	home: string,
	argv: readonly string[],
	env: Readonly<Record<string, string>>,
	ms: number,
	ready?: Promise<void>,
): Promise<Envelope & { exitedEarly: boolean }> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[BIN, "deploy", "agent", "run", ...argv, "--cwd", home, "--json"],
			{
				cwd: REPO,
				env: {
					PATH: process.env.PATH ?? "",
					HOME: home,
					HOBO_HOME: home,
					TMPDIR: home,
					NODE_NO_WARNINGS: "1",
					...env,
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		let exitedEarly = true;
		const stop = () => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			exitedEarly = false;
			child.kill("SIGTERM");
		};
		const timer = setTimeout(stop, ms);
		void ready?.then(stop);
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("close", () => {
			clearTimeout(timer);
			try {
				resolve(
					Object.assign(Object.create(null), JSON.parse(stdout), {
						exitedEarly,
					}),
				);
			} catch {
				reject(new Error(`no JSON envelope: ${stdout}\n${stderr}`));
			}
		});
	});
}

function pick(
	value: JsonValue | undefined,
	...path: string[]
): JsonValue | undefined {
	let at = value;
	for (const key of path) {
		if (isJsonArray(at)) at = at[Number(key)];
		else if (isJsonObject(at)) at = at[key];
		else return undefined;
	}
	return at;
}

it.runIf(Boolean(process.env.CI) && !existsSync(BIN))(
	"the built binary the runner fleet's binary legs run is present in CI",
	() => {
		expect.fail(
			`${BIN} is missing: build @hobo/cli before this suite (pnpm --filter @hobo/cli build)`,
		);
	},
);

describe
	.skipIf(!existsSync(BIN))
	.concurrent(
		"the runner fleet through the built binary",
		{ timeout: slow(180_000) },
		() => {
			it("refuses agent enrollment without a fleet authority and a token on the command line, and decides the fleet's Placement fail-closed", async ({
				onTestFinished,
			}) => {
				const [home, raillessHome] = await Promise.all([
					freshDir(onTestFinished),
					freshDir(onTestFinished),
				]);
				const decideArgs = [
					"placement",
					"decide",
					FLEET,
					"--pipeline",
					FLEET,
					"--node",
					"fleet",
					"--station",
					"local",
				];
				const camps = join(raillessHome, "camps-only.json");
				const hosts = parseRunnerHosts(
					await readFile(
						join(
							REPO,
							"packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hosts.json",
						),
						"utf8",
					),
				);
				if (!hosts.ok) throw new Error("hosts.json does not parse");
				await writeFile(
					camps,
					JSON.stringify({
						camps: runnerFleetTopology(hosts.value, { stationId: "" }),
					}),
				);
				const [applied, raillessSetup] = await Promise.all(
					[home, raillessHome].map((where) =>
						deploy(where, ["pipeline", "apply", "--file", MODULE]),
					),
				);
				expect(applied?.ok, applied?.message).toBe(true);
				expect(existsSync(join(home, "runtime"))).toBe(false);
				expect(raillessSetup?.ok, raillessSetup?.message).toBe(true);

				const [decided, railless] = await Promise.all([
					deploy(home, decideArgs),
					deploy(raillessHome, decideArgs, { HOBO_CD_TOPOLOGY: camps }),
				]);
				const token = await deploy(home, [
					"agent",
					"token",
					"--camp-set",
					FLEET,
					"--camp",
					BOX,
				]);

				expect(token.ok).toBe(false);
				expect(token.code, token.message).toBe("fleet-unavailable");

				expect(decided.ok).toBe(false);
				expect(decided.code).toBe("placement-unsatisfiable");

				expect(railless.code).toBe("rail-providers-unknown");
			});

			it("agent run on a box worker wires the worker's job ports and runs, and so does a local runner", async ({
				onTestFinished,
			}) => {
				const home = await freshDir(onTestFinished);
				const keys = agentKeys();
				const keyFile = join(home, "agent.jwk.json");
				const svidFile = join(home, "agent.svid");
				const config = join(home, "agent.runner-host.json");
				const workerDir = join(home, "worker");
				await mkdir(workerDir);
				await writeFile(keyFile, JSON.stringify(keys.privateJwk));
				await writeFile(svidFile, "");
				await writeFile(
					config,
					JSON.stringify({
						...AGENT_CONFIG,
						worker: { database: join(workerDir, "worker.sqlite") },
					}),
				);
				const argv = [
					"agent",
					"run",
					"--feed",
					"https://station.invalid/v1/cd/",
					"--reconciler",
					"rec_box",
					"--key-file",
					keyFile,
					"--svid-file",
					svidFile,
					"--camp",
					BOX,
				];
				const localConfig = join(home, "agent.local-runner.json");
				await writeFile(
					localConfig,
					JSON.stringify({
						...AGENT_CONFIG,
						hostKind: "developer-device",
						worker: { directory: workerDir },
						controller: { mode: "process", releases: join(home, "releases") },
					}),
				);
				const [boxFeed, localFeed, boxHome, localHome] = await Promise.all([
					stationFeed(),
					stationFeed(),
					freshDir(onTestFinished),
					freshDir(onTestFinished),
				]);
				const [without, runner, local] = await Promise.all([
					deploy(home, argv),
					runAgentFor(
						boxHome,
						argv.slice(2),
						{
							HOBO_CD_TOPOLOGY: MODULE,
							[CD_RUNNER_HOST_ENV]: config,
							...boxFeed.env,
						},
						AGENT_STOP_BACKSTOP_MS,
						boxFeed.firstRequest,
					).finally(boxFeed.close),
					runAgentFor(
						localHome,
						argv.slice(2),
						{
							HOBO_CD_TOPOLOGY: MODULE,
							[CD_RUNNER_HOST_ENV]: localConfig,
							...localFeed.env,
						},
						AGENT_STOP_BACKSTOP_MS,
						localFeed.firstRequest,
					).finally(localFeed.close),
				]);
				expect(without.code).toBe("compose-realizer-missing");
				expect(runner.exitedEarly, runner.message).toBe(false);
				expect(runner.ok, runner.message).toBe(true);
				expect(pick(runner.data, "reconcilerId")).toBe("rec_box");
				expect(boxFeed.contacted()).toBe(true);

				expect(local.exitedEarly, local.message).toBe(false);
				expect(local.ok, local.message).toBe(true);
				expect(localFeed.contacted()).toBe(true);
			});
		},
	);

function loopback(
	handle: (
		request: Parameters<HttpTransport>[0] & object,
	) => Promise<FeedResponse>,
): HttpTransport {
	return async (request: TransportRequest) => {
		const response = await handle(request);
		let body: string;
		if (response.body instanceof Uint8Array)
			body = new TextDecoder().decode(response.body);
		else {
			const parts: string[] = [];
			for await (const chunk of response.body)
				parts.push(new TextDecoder().decode(chunk));
			body = parts.join("");
		}
		return { status: response.status, headers: { ...response.headers }, body };
	};
}

async function openFleet(
	extra: Partial<Parameters<typeof openCdRuntime>[0]> = {},
	fleetHosts: readonly string[] = [],
) {
	const home = await freshDir();
	const declared = parseRunnerHosts(
		await readFile(
			join(
				REPO,
				"packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hosts.json",
			),
			"utf8",
		),
	);
	if (!declared.ok) throw new Error("hosts.json does not parse");
	const hosts = parseRunnerHosts(
		JSON.stringify([
			...declared.value,
			...fleetHosts.map((id) => ({
				id,
				kind: "fleet-device",
				runnerLabels: ["hobo"],
				ring: "fleet",
			})),
		]),
	);
	if (!hosts.ok) throw new Error(hosts.problems.join("; "));
	const boxes = new Map<
		CampId,
		Readonly<{
			hostId: string;
			host: FakeRunnerHost;
			worker: ReturnType<typeof workerHostFiles>;
			config: string;
		}>
	>();
	for (const runner of hosts.value) {
		const workerDir = join(home, `worker-${runner.id}`);
		await mkdir(workerDir);
		const worker = workerHostFiles(join(workerDir, "worker.sqlite"));
		const host = new FakeRunnerHost({
			hostId: runner.id,
			labels: runner.runnerLabels,
			running: PREVIOUS,
			unhealthy: [BROKEN],
			worker,
		});
		await host.beat();
		const config = join(home, `agent.${runner.id}.json`);
		await writeFile(
			config,
			JSON.stringify({
				...AGENT_CONFIG,
				hostId: runner.id,
				hostKind: runner.kind,
				worker: { database: worker.database },
			}),
		);
		boxes.set(`hobo-ci-runners/${runner.id}` as CampId, {
			hostId: runner.id,
			host,
			worker,
			config,
		});
	}
	const clock = boxes.get(BOX)?.host;
	if (!clock) throw new Error("hosts.json declares no box");
	const now = () => clock.nowMs;
	async function advance(ms: number) {
		for (const { host } of boxes.values()) {
			host.nowMs += ms;
			await host.beat();
		}
	}
	const delivery = runnerFleetDelivery(hosts.value, {
		repository: "Hobo-Labs/HoBo",
	});
	const module = join(home, "hobo.delivery.mjs");
	const exports = {
		...delivery,
		camps: runnerFleetTopology(hosts.value, { stationId: "" }),
		rails: [runnerFleetRail()],
	};
	await writeFile(
		module,
		Object.entries(exports)
			.map(
				([name, value]) => `export const ${name} = ${JSON.stringify(value)};`,
			)
			.join("\n"),
	);
	const env = { HOBO_HOME: home };
	const ingestErrors: Error[] = [];
	const fleet = await runnerFleetAuthority(now);
	const opened = await openCdRuntime({
		env,
		home,
		cwd: home,
		simulate: false,
		now,
		topologyFiles: [module],
		http: registry,
		fleet,
		onRunnerHostIngestError: (error) => ingestErrors.push(error),
		...extra,
	});
	if (!opened.ok) throw new Error(opened.reasons[0]?.message);
	const station = opened.value;
	const agentStores: { close(): Promise<void> }[] = [];
	try {
		const operator = (id: string): CdContext => ({
			tenant: station.config.tenant,
			principal: { kind: "user", id },
			now,
		});
		const applied = await runCdDeploySubcommand(
			station.host,
			["pipeline", "apply"],
			{ file: module, format: "json" },
		);
		expect(applied.ok, applied.message).toBe(true);

		const agents = new Map<
			CampId,
			Readonly<{
				agent: ReturnType<typeof agentReconciler>;
				agentCtx: CdContext;
			}>
		>();
		for (const [campId, box] of boxes) {
			const token = await station.cd.enrollment.issueToken(
				{
					campSet: FLEET,
					campIds: [campId],
					mode: ReconcilerMode.AGENT,
					ttlMs: 600_000,
				},
				operator("ops-alice"),
			);
			if (!token.ok) throw new Error(token.reasons[0]?.message);
			const { keys, built } = await agentEnrollment(token.value.token, now());
			const enrolled = await station.cd.enrollment.enroll(
				{ request: built.request, dpopProof: built.dpopProof, campIds: [] },
				operator("ops-alice"),
			);
			if (!enrolled.ok) throw new Error(enrolled.reasons[0]?.message);
			const reconcilerId = enrolled.value.reconciler
				.reconcilerId as ReconcilerId;
			expect(
				(
					await station.cd.enrollment.approveKey(
						reconcilerId,
						operator("ops-alice"),
					)
				).ok,
			).toBe(true);
			expect(
				(
					await station.cd.enrollment.accept(
						{ reconcilerId, campIds: [campId] },
						operator("ops-bob"),
					)
				).ok,
			).toBe(true);
			const chosen = await agentRealizer({
				simulate: false,
				env: { [CD_RUNNER_HOST_ENV]: box.config },
				cwd: home,
				now,
				sleep: advance,
				campIds: [campId],
				simulated: () => {
					throw new Error("not simulated");
				},
				runnerHost: box.host.ports(),
			});
			if (!chosen.ok) throw new Error(chosen.reasons[0]?.message);
			const agentStore = await openCdStore({ backend: "memory" }, { now });
			agentStores.push(agentStore);
			const agent = agentReconciler({
				feedUrl: "https://station.test/v1/cd/",
				reconcilerId,
				privateJwk: keys.sign,
				svid: "",
				credential: memberCredential(fleet, keys.sign, reconcilerId, now),
				campIds: [campId],
				realizer: chosen.value,
				store: agentStore.store,
				tenant: station.config.tenant,
				now,
				http: loopback(async (request) => {
					const url = new URL(request.url);
					return station.cd.feed.handle(
						{
							method: request.method,
							path: `${url.pathname}${url.search}`,
							headers: request.headers,
							body: new TextEncoder().encode(request.body ?? ""),
						},
						new AbortController().signal,
					);
				}),
			});
			agents.set(campId, {
				agent,
				agentCtx: {
					tenant: station.config.tenant,
					principal: { kind: "service", id: `agent:${reconcilerId}` },
					now,
				},
			});
		}

		const ops = operator("ops-alice");
		await station.cd.inventory.tick(ops);

		async function recordFreight(image: string) {
			const recorded = await station.cd.ingest.manifest(
				{
					manifest: fromJson(FreightManifestRecordSchema, {
						schemaVersion: "hobo.freight-manifest/v1",
						bindle: FLEET,
						declarationHash: `sha256:${createHash("sha256").update(`${FLEET}@${image}`).digest("hex")}`,
						artifacts: [
							{
								name: "hobo-ci-worker",
								kind: "ARTIFACT_KIND_OCI_IMAGE",
								digest: digestOf(image),
								coordinate: image,
								ecosystem: "oci",
							},
						],
					}),
				},
				ops,
			);
			if (!recorded.ok) throw new Error(recorded.reasons[0]?.message);
			return recorded.value;
		}
		async function discoverFreight(image: string) {
			const source = (await station.cd.sources.list()).find(
				(entry) => entry.name === RUNNER_IMAGE_SOURCE,
			);
			if (!source) throw new Error("the fleet's source is not applied");
			const recorded = await station.cd.freight.record(
				{
					manifest: fromJson(FreightManifestRecordSchema, {
						schemaVersion: "hobo.freight-manifest/v1",
						bindle: FLEET,
						declarationHash: definitionDigest(source),
						artifacts: [
							{
								name: "hobo-ci-worker",
								kind: "ARTIFACT_KIND_OCI_IMAGE",
								digest: digestOf(image),
								coordinate: image,
								ecosystem: "oci",
							},
						],
						labels: { [SOURCE_LABEL]: RUNNER_IMAGE_SOURCE },
					}),
					origin: FreightOrigin.SOURCE_DISCOVERY,
					sourceName: RUNNER_IMAGE_SOURCE,
				},
				ops,
			);
			if (!recorded.ok) throw new Error(recorded.reasons[0]?.message);
			return recorded.value;
		}
		async function setFor(
			image: string,
			deltaId: string,
			freightId: string,
			campId: CampId = BOX,
		) {
			const resolved = runnerHostResolvedSet({
				campId,
				image,
				tenant: station.config.tenant,
			});
			const current = await station.cd.desired.current(campId);
			const base = current
				? await station.cd.desired.resolved(current)
				: undefined;
			const delta = await station.cd.desired.open(
				create(DeltaRecordSchema, {
					deltaId,
					campId,
					freightId,
					baseSetId: current?.setId ?? "",
					intent: "promote",
					changes: diffResolvedSets(base, resolved),
				}),
				ops,
			);
			if (!delta.ok) throw new Error(delta.reasons[0]?.message);
			const set = await station.cd.desired.apply(
				{
					deltaId,
					gateDecisionId: `gate-${deltaId}`,
					resolved,
					origin: SetOrigin.PROMOTION,
				},
				ops,
			);
			if (!set.ok) throw new Error(set.reasons[0]?.message);
			return set.value;
		}

		const box = boxes.get(BOX);
		const boxAgent = agents.get(BOX);
		if (!box || !boxAgent) throw new Error("no box agent");
		return {
			station,
			host: box.host,
			worker: box.worker,
			boxes,
			agents,
			advance,
			now,
			ingestErrors,
			operator,
			ops,
			agent: boxAgent.agent,
			agentCtx: boxAgent.agentCtx,
			recordFreight,
			discoverFreight,
			setFor,
			async close() {
				for (const store of agentStores) await store.close();
				await station.close();
			},
		};
	} catch (error) {
		for (const store of agentStores) await store.close();
		await station.close();
		throw error;
	}
}

describe("the runner fleet delivered in process (durable SQLite, fake runner host)", () => {
	it("enrolls, decides placement, defers an unready pilot host, swaps the controller digest and restores it on a failed verify", {
		timeout: 120_000,
	}, async () => {
		const fleet = await openFleet();
		const {
			station,
			host,
			worker,
			now,
			ingestErrors,
			ops,
			agent,
			agentCtx,
			recordFreight,
			setFor,
		} = fleet;
		try {
			const unplaced = await station.cd.placement.decide(
				{
					placement: FLEET,
					pipeline: FLEET,
					node: "fleet",
					stationId: station.config.stationId,
					subject: { classifications: [], residency: [] },
				},
				ops,
			);
			expect(unplaced.ok ? "" : unplaced.reasons[0]?.code).toBe(
				"placement-unsatisfiable",
			);

			const baseline = await recordFreight(PREVIOUS);
			await setFor(PREVIOUS, "delta_e2e_baseline", baseline.freightId);
			const adopted = await agent.reconcileOnce(BOX, agentCtx);
			expect(ReconcileStatus[adopted.status]).toBe("CONVERGED");
			expect(host.calls).not.toContain(`pull ${PREVIOUS}`);
			await station.cd.inventory.tick(ops);
			const reachable = await station.cd.inventory.status(BOX);
			expect(reachable?.taints).toEqual([]);
			expect(
				reachable?.conditions.some(
					(c) =>
						c.type === CampConditionType.READY &&
						c.status === ConditionStatus.TRUE &&
						c.reason === "runner-host-healthy",
				),
			).toBe(true);

			const decided = await station.cd.placement.decide(
				{
					placement: FLEET,
					pipeline: FLEET,
					node: "fleet",
					stationId: station.config.stationId,
					subject: { classifications: [], residency: [] },
				},
				ops,
			);
			if (!decided.ok) throw new Error(decided.reasons[0]?.message);
			const box = decided.value.candidates.find((c) => c.campId === BOX);
			expect(box?.selected).toBe(true);
			expect(
				decided.value.groups.find((g) => g.name === "pilot")?.campIds,
			).toEqual([BOX]);

			const ingest = (ready: boolean) =>
				ingestRunnerHostHealth({
					inventory: station.cd.inventory,
					observation: create(ReconcileObservationRecordSchema, {
						campId: BOX,
						resources: [
							create(ResourceObservationSchema, {
								resource: "runner-controller",
								kind: "hobo-ci.runner-host/v1",
							}),
						],
						claims: [
							{
								name: "hobo.ci/observation",
								value: ready ? "fresh" : "expired",
							},
							{
								name: "hobo.ci/observation-valid-until",
								value: new Date(
									host.nowMs + (ready ? 60_000 : -1),
								).toISOString(),
							},
							{ name: "hobo.ci/runner-host-ready", value: String(ready) },
						].map((claim) => create(CampClaimRecordSchema, claim)),
					}),
					tenant: station.config.tenant,
					now,
				});
			expect(await ingest(false)).toEqual({ ingested: true, ready: false });

			const freight = await recordFreight(TARGET);
			const pipeline = await station.cd.pipelines.get(FLEET);
			const node = pipeline?.nodes.find((n) => n.name === "fleet");
			if (!node?.fanout) throw new Error("the fleet node has no fan-out");
			expect(FanoutStrategy[node.fanout.strategy]).toBe(
				"PROGRESSIVE_PER_GROUP",
			);
			const started = await station.cd.fanout.start(
				{
					pipeline: FLEET,
					node: "fleet",
					freightId: freight.freightId as FreightId,
					decision: decided.value,
					fanout: node.fanout,
					departure: node.departure,
					idempotencyKey: "fanout-e2e-1",
				},
				ops,
			);
			if (!started.ok) throw new Error(started.reasons[0]?.message);
			const progressed = async () => {
				const out: { campId: string; outcome: string; code: string }[] = [];
				for await (const event of station.store.read(
					`cd-fanout-${started.value.fanoutId}`,
				))
					if (event.type === "fanout.Progressed")
						out.push({
							campId: String(pick(event.data, "campId")),
							outcome: String(pick(event.data, "outcome")),
							code: String(pick(event.data, "reasons", "0", "code") ?? ""),
						});
				return out;
			};
			await station.cd.fanout.tick(ops);
			expect((await progressed())[0]).toEqual({
				campId: BOX,
				outcome: "deferred",
				code: "camp-tainted",
			});
			expect(await ingest(true)).toEqual({ ingested: true, ready: true });
			await station.cd.fanout.tick(ops);
			expect((await progressed()).map((p) => p.outcome)).toContain("requested");

			const swapped = await setFor(
				TARGET,
				"delta_e2e_target",
				freight.freightId,
			);
			const converged = await agent.reconcileOnce(BOX, agentCtx);
			expect(ReconcileStatus[converged.status]).toBe("CONVERGED");
			expect(converged.setId).toBe(swapped.setId);
			expect(converged.resources[0]?.physicalId).toBe(
				`hobo-ci-runners/box/controller@${digestOf(TARGET)}`,
			);
			expect(host.runningImage()).toBe(TARGET);
			expect(host.calls).toEqual(
				expect.arrayContaining([`pull ${TARGET}`, `stop ${PREVIOUS}`]),
			);
			expect(existsSync(worker.admissionPaused)).toBe(false);

			const broken = await recordFreight(BROKEN);
			await setFor(BROKEN, "delta_e2e_broken", broken.freightId);
			const blocked = await agent.reconcileOnce(BOX, agentCtx);
			expect(ReconcileStatus[blocked.status]).toBe("BLOCKED");
			expect(blocked.reasons.at(-1)?.code).toBe("runner-host-verify-failed");
			expect(host.runningImage()).toBe(TARGET);
			expect(host.admission).toBe(true);
			expect(blocked.resources[0]?.physicalId).toBe(
				`hobo-ci-runners/box/controller@${digestOf(TARGET)}`,
			);
			const after = await station.cd.desired.status(BOX);
			expect(ReconcileStatus[after?.status ?? 0]).toBe("BLOCKED");
			expect(
				(await station.cd.inventory.status(BOX))?.taints.some(
					(t) =>
						t.key === RUNNER_HOST_UNREADY_TAINT &&
						t.effect === TaintEffect.NO_PLACE,
				),
			).toBe(false);
			expect(ingestErrors).toEqual([]);
		} finally {
			await fleet.close();
		}
	});

	it("a fan-out's pilot promotion writes the runner-host Set, the agent converges it, the pilot qualifies and the next group starts; a failed verify restores the previous digest", {
		timeout: 120_000,
	}, async () => {
		const budgetAsked: string[] = [];
		const MESH = "hobo-ci-runners/mesh-a" as CampId;
		const fleet = await openFleet(
			{
				fanoutCost: {
					quote: async () => 1,
					budget: async (stationId) => {
						budgetAsked.push(stationId);
						return { limit: 10, used: 0 };
					},
				},
			},
			["mesh-a"],
		);
		const {
			station,
			ops,
			boxes,
			agents,
			advance,
			ingestErrors,
			recordFreight,
			discoverFreight,
			setFor,
		} = fleet;
		const agentOf = (campId: CampId) => {
			const found = agents.get(campId);
			if (!found) throw new Error(`no agent for ${campId}`);
			return found;
		};
		const hostOf = (campId: CampId) => {
			const found = boxes.get(campId)?.host;
			if (!found) throw new Error(`no host for ${campId}`);
			return found;
		};
		const reconcile = (campId: CampId) =>
			agentOf(campId).agent.reconcileOnce(campId, agentOf(campId).agentCtx);
		async function rowOf(campId: CampId) {
			const current = await station.cd.desired.current(campId);
			const resolved = current
				? await station.cd.desired.resolved(current)
				: undefined;
			return {
				set: current,
				row: resolved?.plan.resources.find(
					(resource) => resource.productId === "hobo-ci.runner-host/v1",
				),
				match: resolved?.matches[0],
			};
		}
		async function progressed(fanoutId: string) {
			const out: { campId: string; outcome: string; code: string }[] = [];
			for await (const event of station.store.read(`cd-fanout-${fanoutId}`))
				if (event.type === "fanout.Progressed")
					out.push({
						campId: String(pick(event.data, "campId")),
						outcome: String(pick(event.data, "outcome")),
						code: String(pick(event.data, "reasons", "0", "code") ?? ""),
					});
			return out;
		}
		async function runMinutes(done: () => Promise<boolean>, stepMs = 60_000) {
			for (let step = 0; step < 30 && !(await done()); step += 1) {
				await advance(stepMs);
				for (const campId of [BOX, MESH]) await reconcile(campId);
				await stationTick();
			}
			expect(await done()).toBe(true);
		}
		async function stationTick() {
			await station.cd.inventory.tick(ops);
			await station.cd.fanout.tick(ops);
			await station.cd.promotions.tick(ops);
			await station.cd.rollouts.tick(ops);
			await station.cd.verification.tick(ops);
			await station.cd.promotions.tick(ops);
			await station.cd.fanout.tick(ops);
		}
		try {
			const baseline = await recordFreight(PREVIOUS);
			for (const campId of [BOX, MESH]) {
				await setFor(
					PREVIOUS,
					`delta_adopt_${campId.split("/")[1]}`,
					baseline.freightId,
					campId,
				);
				expect(ReconcileStatus[(await reconcile(campId)).status]).toBe(
					"CONVERGED",
				);
			}
			await station.cd.inventory.tick(ops);
			const decided = await station.cd.placement.decide(
				{
					placement: FLEET,
					pipeline: FLEET,
					node: "fleet",
					stationId: station.config.stationId,
					subject: { classifications: [], residency: [] },
				},
				ops,
			);
			if (!decided.ok) throw new Error(decided.reasons[0]?.message);
			expect(
				decided.value.groups.map((group) => [group.name, group.campIds]),
			).toEqual([
				["pilot", [BOX]],
				["fleet", [MESH]],
			]);
			const pipeline = await station.cd.pipelines.get(FLEET);
			const node = pipeline?.nodes.find((n) => n.name === "fleet");
			if (!node?.fanout) throw new Error("the fleet node has no fan-out");
			expect(RolloutStrategy[node.strategy]).toBe("ALL_AT_ONCE");

			const target = await discoverFreight(TARGET);
			const started = await station.cd.fanout.start(
				{
					pipeline: FLEET,
					node: "fleet",
					freightId: target.freightId as FreightId,
					decision: decided.value,
					fanout: node.fanout,
					departure: node.departure,
					idempotencyKey: "fanout-e2e-target",
				},
				ops,
			);
			if (!started.ok) throw new Error(started.reasons[0]?.message);
			const fanoutId = started.value.fanoutId;

			await stationTick();
			await stationTick();
			expect(budgetAsked).toContain(station.config.stationId);
			const [promotion] = await station.cd.promotions.list({ campId: BOX });
			expect(promotion?.fanoutId).toBe(fanoutId);
			const pilot = await rowOf(BOX);
			expect(pilot.set?.freightId).toBe(target.freightId);
			expect(pilot.set?.origin).toBe(SetOrigin.PROMOTION);
			expect(pilot.row?.name).toBe("runner-controller");
			expect(pilot.row?.realizationParameters).toEqual({ image: TARGET });
			expect(pilot.match?.providerId).toBe("self-hosted");
			expect((await rowOf(MESH)).set?.freightId).toBe(baseline.freightId);
			expect((await progressed(fanoutId)).map((p) => p.campId)).not.toContain(
				MESH,
			);

			const converged = await reconcile(BOX);
			expect(ReconcileStatus[converged.status]).toBe("CONVERGED");
			expect(converged.setId).toBe(pilot.set?.setId);
			expect(hostOf(BOX).runningImage()).toBe(TARGET);
			expect(hostOf(BOX).calls).toEqual(
				expect.arrayContaining([`pull ${TARGET}`, `stop ${PREVIOUS}`]),
			);

			await runMinutes(async () =>
				(await progressed(fanoutId)).some((p) => p.campId === MESH),
			);
			const afterPilot = await progressed(fanoutId);
			expect(afterPilot).toContainEqual({
				campId: BOX,
				outcome: "succeeded",
				code: "",
			});
			expect(afterPilot.find((p) => p.campId === MESH)?.outcome).toBe(
				"requested",
			);
			const next = await rowOf(MESH);
			expect(next.set?.freightId).toBe(target.freightId);
			expect(next.row?.realizationParameters).toEqual({ image: TARGET });
			expect(ReconcileStatus[(await reconcile(MESH)).status]).toBe("CONVERGED");
			expect(hostOf(MESH).runningImage()).toBe(TARGET);
			await runMinutes(async () =>
				(await progressed(fanoutId)).some(
					(p) => p.campId === MESH && p.outcome === "succeeded",
				),
			);

			const broken = await discoverFreight(BROKEN);
			const halted = await station.cd.fanout.start(
				{
					pipeline: FLEET,
					node: "fleet",
					freightId: broken.freightId as FreightId,
					decision: decided.value,
					fanout: node.fanout,
					departure: node.departure,
					idempotencyKey: "fanout-e2e-broken",
				},
				ops,
			);
			if (!halted.ok) throw new Error(halted.reasons[0]?.message);
			await stationTick();
			await stationTick();
			expect((await rowOf(BOX)).row?.realizationParameters).toEqual({
				image: BROKEN,
			});
			const blocked = await reconcile(BOX);
			expect(ReconcileStatus[blocked.status]).toBe("BLOCKED");
			expect(blocked.reasons.at(-1)?.code).toBe("runner-host-verify-failed");
			expect(hostOf(BOX).runningImage()).toBe(TARGET);
			expect(hostOf(BOX).admission).toBe(true);
			await runMinutes(
				async () =>
					(await progressed(halted.value.fanoutId)).some(
						(p) => p.campId === BOX && p.outcome === "failed",
					),
				10 * 60_000,
			);
			expect(
				hostOf(BOX).calls.filter((call) => call === `pull ${BROKEN}`),
			).toHaveLength(1);
			expect(hostOf(BOX).runningImage()).toBe(TARGET);
			const promotionsOfBox = await station.cd.promotions.list({ campId: BOX });
			const failedPromotion = promotionsOfBox.find(
				(p) => p.freightId === broken.freightId,
			);
			expect(failedPromotion).toBeDefined();
			expect(
				promotionsOfBox.some(
					(p) =>
						p.freightId === target.freightId &&
						PromotionState[p.state] === "ROLLED_BACK",
				),
			).toBe(true);
			expect((await rowOf(BOX)).set?.freightId).toBe(target.freightId);
			expect((await rowOf(BOX)).row?.realizationParameters).toEqual({
				image: TARGET,
			});
			expect(ReconcileStatus[(await reconcile(BOX)).status]).toBe("CONVERGED");
			expect(PromotionState[failedPromotion?.state ?? 0]).toBe("FAILED");
			expect(
				(await progressed(halted.value.fanoutId)).map((p) => p.campId),
			).not.toContain(MESH);
			expect(hostOf(MESH).runningImage()).toBe(TARGET);
			expect(ingestErrors).toEqual([]);
		} finally {
			await fleet.close();
		}
	});
	it("swaps a process host to the release its Freight pairs with the image, from the delivery module's source down to the supervisor", {
		timeout: 120_000,
	}, async () => {
		const home = await freshDir();
		const dataDirectory = join(home, "data");
		const host = new SupervisedRunnerHost({ dataDirectory });
		const now = () => host.nowMs;
		const hosts = parseRunnerHosts(
			await readFile(
				join(
					REPO,
					"packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hosts.json",
				),
				"utf8",
			),
		);
		if (!hosts.ok) throw new Error("hosts.json does not parse");
		const delivery = runnerFleetDelivery(hosts.value, {
			repository: "Hobo-Labs/HoBo",
			releaseIndexBase: "https://releases.hobo.test/hobo-ci/",
		});
		const [source] = delivery.sources;
		const subscription = (name: string) => {
			const found = source?.subscriptions.find(
				(entry) => entry.artifactName === name,
			);
			if (!found) throw new Error(`the source has no ${name} subscription`);
			return found;
		};
		const module = join(home, "hobo.delivery.mjs");
		await writeFile(
			module,
			Object.entries({
				...delivery,
				camps: runnerFleetTopology(hosts.value, { stationId: "" }),
				rails: [runnerFleetRail()],
			})
				.map(
					([name, value]) => `export const ${name} = ${JSON.stringify(value)};`,
				)
				.join("\n"),
		);
		const releases = join(home, "releases");
		await mkdir(releases);
		const bodies = ["export const v = 1;\n", "export const v = 2;\n"];
		const releaseDigests: string[] = [];
		for (const body of bodies) {
			const hex = createHash("sha256").update(body).digest("hex");
			await writeFile(join(releases, `${hex}.mjs`), body);
			releaseDigests.push(`sha256:${hex}`);
		}
		const agentConfig = join(home, "agent.runner-host.json");
		await writeFile(
			agentConfig,
			JSON.stringify({
				...AGENT_CONFIG,
				worker: { database: host.files.database },
				controller: { mode: "process", releases },
			}),
		);
		const fleet = await runnerFleetAuthority(now);
		const opened = await openCdRuntime({
			env: { HOBO_HOME: home },
			home,
			cwd: home,
			simulate: false,
			now,
			topologyFiles: [module],
			http: registry,
			fleet,
		});
		if (!opened.ok) throw new Error(opened.reasons[0]?.message);
		const station = opened.value;
		try {
			const ops: CdContext = {
				tenant: station.config.tenant,
				principal: { kind: "user", id: "ops-alice" },
				now,
			};
			const applied = await runCdDeploySubcommand(
				station.host,
				["pipeline", "apply"],
				{ file: module, format: "json" },
			);
			expect(applied.ok, applied.message).toBe(true);
			const appliedSource = (await station.cd.sources.list()).find(
				(entry) => entry.name === RUNNER_IMAGE_SOURCE,
			);
			expect(appliedSource?.assembly).toBe(AssemblyRule.SAME_VERSION);
			expect(appliedSource?.subscriptions).toHaveLength(3);

			const worker = subscription(RUNNER_RELEASE_ARTIFACTS.workerRelease);
			const image = subscription("hobo-ci-worker");
			async function recordVersion(index: number, release: string) {
				const body = bodies[index] ?? "";
				await station.cd.artifacts.put(
					new TextEncoder().encode(body),
					{
						name: worker.artifactName,
						kind: ArtifactKind.FUNCTION_BUNDLE,
						mediaType: "text/javascript",
					},
					ops,
				);
				const version = ["previous", "target"][index] ?? "";
				const manifestDigest = digestOf(imageOf(version));
				const recorded = await station.cd.ingest.manifest(
					{
						manifest: fromJson(FreightManifestRecordSchema, {
							schemaVersion: "hobo.freight-manifest/v1",
							bindle: FLEET,
							declarationHash: `sha256:${createHash("sha256").update(`${FLEET}@${version}`).digest("hex")}`,
							artifacts: [
								{
									name: image.artifactName,
									kind: image.artifactKind,
									digest: manifestDigest,
									coordinate: imageOf(version),
									ecosystem: "oci",
								},
								{
									name: worker.artifactName,
									kind: worker.artifactKind,
									digest: release,
									coordinate: `https://releases.hobo.test/hobo-ci/${release.slice(7)}.mjs`,
									ecosystem: "http",
								},
							],
						}),
					},
					ops,
				);
				if (!recorded.ok) throw new Error(recorded.reasons[0]?.message);
				return recorded.value;
			}

			const token = await station.cd.enrollment.issueToken(
				{
					campSet: FLEET,
					campIds: [BOX],
					mode: ReconcilerMode.AGENT,
					ttlMs: 600_000,
				},
				ops,
			);
			if (!token.ok) throw new Error(token.reasons[0]?.message);
			const { keys, built } = await agentEnrollment(token.value.token, now());
			const enrolled = await station.cd.enrollment.enroll(
				{ request: built.request, dpopProof: built.dpopProof, campIds: [] },
				ops,
			);
			if (!enrolled.ok) throw new Error(enrolled.reasons[0]?.message);
			const reconcilerId = enrolled.value.reconciler
				.reconcilerId as ReconcilerId;
			await station.cd.enrollment.approveKey(reconcilerId, ops);
			const accepted = await station.cd.enrollment.accept(
				{ reconcilerId, campIds: [BOX] },
				{ ...ops, principal: { kind: "user", id: "ops-bob" } },
			);
			expect(accepted.ok).toBe(true);
			const chosen = await agentRealizer({
				simulate: false,
				env: { [CD_RUNNER_HOST_ENV]: agentConfig },
				cwd: home,
				now,
				sleep: async (ms) => {
					host.nowMs += ms;
					await host.tick();
				},
				campIds: [BOX],
				simulated: () => {
					throw new Error("not simulated");
				},
			});
			if (!chosen.ok) throw new Error(chosen.reasons[0]?.message);
			const agentStore = await openCdStore({ backend: "memory" }, { now });
			const agent = agentReconciler({
				feedUrl: "https://station.test/v1/cd/",
				reconcilerId,
				privateJwk: keys.sign,
				svid: "",
				credential: memberCredential(fleet, keys.sign, reconcilerId, now),
				campIds: [BOX],
				realizer: chosen.value,
				store: agentStore.store,
				tenant: station.config.tenant,
				now,
				http: loopback(async (request) => {
					const url = new URL(request.url);
					return station.cd.feed.handle(
						{
							method: request.method,
							path: `${url.pathname}${url.search}`,
							headers: request.headers,
							body: new TextEncoder().encode(request.body ?? ""),
						},
						new AbortController().signal,
					);
				}),
			});
			const agentCtx: CdContext = {
				tenant: station.config.tenant,
				principal: { kind: "service", id: `agent:${reconcilerId}` },
				now,
			};
			async function converge(index: number) {
				const release = releaseDigests[index] ?? "";
				const freight = await recordVersion(index, release);
				const parameters = runnerHostRealizationParameters(
					freight.manifest?.artifacts ?? [],
				);
				if (!parameters) throw new Error("the Freight has no image");
				const resolved = runnerHostResolvedSet({
					campId: BOX,
					parameters,
					tenant: station.config.tenant,
				});
				const current = await station.cd.desired.current(BOX);
				const deltaId = `delta_process_${index}`;
				const delta = await station.cd.desired.open(
					create(DeltaRecordSchema, {
						deltaId,
						campId: BOX,
						freightId: freight.freightId,
						baseSetId: current?.setId ?? "",
						intent: "promote",
						changes: diffResolvedSets(
							current ? await station.cd.desired.resolved(current) : undefined,
							resolved,
						),
					}),
					ops,
				);
				if (!delta.ok) throw new Error(delta.reasons[0]?.message);
				const set = await station.cd.desired.apply(
					{
						deltaId,
						gateDecisionId: `gate-${deltaId}`,
						resolved,
						origin: SetOrigin.PROMOTION,
					},
					ops,
				);
				if (!set.ok) throw new Error(set.reasons[0]?.message);
				return {
					parameters,
					observed: await agent.reconcileOnce(BOX, agentCtx),
				};
			}

			const first = await converge(0);
			expect(ReconcileStatus[first.observed.status]).toBe("CONVERGED");
			expect(host.running()).toEqual([releaseDigests[0]]);
			const second = await converge(1);
			expect(ReconcileStatus[second.observed.status]).toBe("CONVERGED");
			expect(second.parameters.workerRelease).toBe(
				`${RUNNER_RELEASE_ARTIFACTS.workerRelease}@${releaseDigests[1]}`,
			);
			expect(digestOf(second.parameters.image)).not.toBe(releaseDigests[1]);
			expect(host.running()).toEqual([releaseDigests[1]]);
			expect(second.observed.resources[0]?.physicalId).toBe(
				`hobo-ci-runners/box/controller@${releaseDigests[1]}`,
			);
			await agentStore.close();
		} finally {
			await station.close();
		}
	});
});
