import { ACTIVE_STATES, type Lease } from "@hobo/ci-core";
import {
	createResolverRegistry,
	type HttpTransport,
	parseResolveOutcome,
	parseResolveRequest,
	RESOLVER_CONTRACT,
	type ResolveOutcome,
	type ResolveRequest,
	ResolverError,
	type ResourceResolver,
	type TrafficRoutingProviderProfile,
} from "@hobo/core";
import { Health, type Observation } from "@hobo/fleet-core";
import { z } from "zod";
import type { DepsImageDockerPort } from "./isolated-worker/deps-image.js";
import type {
	DockerContainer,
	DockerDriver,
	IsolatedContainerSpec,
} from "./isolated-worker/docker-driver.js";
import type { GithubRunnerPresence } from "./jit-runner-presence.js";
import { runnerCustody } from "./job-runner-custody.js";
import {
	RUNNER_FLEET_BINDLE,
	RUNNER_FLEET_CAMP_SET,
	RUNNER_FLEET_YARD,
	RUNNER_HOST_PRODUCT_ID,
	type RunnerHostKind,
	servedLabelClaims,
} from "./runner-fleet-delivery.js";

export { RUNNER_HOST_PRODUCT_ID };
export const RUNNER_HOST_PROVIDER_ID = "hobo-ci";
export const RUNNER_CONTROLLER_CONTAINER_PREFIX = "hoboci-runner-controller-";
export const RUNNER_HOST_DIRECTIVES = Object.freeze(["drainDeadlineMs"]);
export const RUNNER_HOST_RETAINED_FIELDS = Object.freeze([
	"busyRunners",
	"freeSlots",
	"inFlightJobs",
	"onlineRunners",
]);

/** The box worker's drain (`deploy/restart-worker.sh`): two hours. */
const DEFAULT_DRAIN_DEADLINE_MS = 2 * 60 * 60_000;
const DEFAULT_VERIFY_DEADLINE_MS = 5 * 60_000;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const MAX_DRAIN_DEADLINE_MS = 24 * 60 * 60_000;
/** The controller is long-lived; the driver labels every container with a timeout. */
const CONTROLLER_TIMEOUT_MS = 365 * 24 * 60 * 60_000;
const HOST_ID = /^[a-z0-9][a-z0-9-]{0,62}$/u;
const DIGEST_HEX = /^[0-9a-f]{64}$/u;
const IMAGE_BY_DIGEST =
	/^(?<repository>[a-z0-9][a-z0-9._/:-]{0,254})@sha256:(?<hex>[0-9a-f]{64})$/u;

export const RUNNER_HOST_TRAFFIC_ROUTING_PROFILE: TrafficRoutingProviderProfile =
	Object.freeze({
		provider: RUNNER_HOST_PROVIDER_ID,
		offerings: Object.freeze([]),
		fallbacks: Object.freeze([]),
	});

const JOB_ROUTING =
	"Jobs reach a runner host through GitHub's queue, the route job and the relay; the host serves no request traffic CD could shift";

/** Every traffic-routing offering, declared absent with the reason. */
export const RUNNER_HOST_TRAFFIC_ROUTING_ABSENT: readonly Readonly<{
	offeringId: string;
	reason: string;
}>[] = Object.freeze(
	[
		"dns.failover",
		"dns.weighted",
		"driver.route-bind",
		"edge.canary",
		"edge.header",
		"edge.path",
		"inprocess.weighted",
		"lb.health",
		"lb.lifecycle",
		"lb.locality",
		"lb.weighted",
		"mesh.optional",
		"observe.health",
		"observe.location",
		"overlay.funnel",
		"overlay.funnel.multi",
		"resiliency.edge",
	].map((offeringId) => Object.freeze({ offeringId, reason: JOB_ROUTING })),
);

/** Typed `RESOLVER_PRODUCT_UNSUPPORTED` for a product this realizer does not own. */
export function runnerHostProductRefusal(
	productId: string,
): ResolverError | undefined {
	if (productId === RUNNER_HOST_PRODUCT_ID) return undefined;
	return new ResolverError(
		"RESOLVER_PRODUCT_UNSUPPORTED",
		`runner-host-product-unsupported: the runner-host realizer realizes only ${RUNNER_HOST_PRODUCT_ID}, not ${JSON.stringify(productId)}`,
		productId,
	);
}

// ── Host ports ─────────────────────────────────────────────────────────────

/** The container interface: the isolated worker's Docker driver plus the deps-image pull. */
export type RunnerControllerContainers = Pick<
	DockerDriver,
	"create" | "start" | "stop" | "remove" | "isRunning"
> &
	Required<Pick<DockerDriver, "inspectImage" | "list">> &
	Pick<DepsImageDockerPort, "pull">;

export const CONTROLLER_DIGEST_LABEL = "hobo.ci/controller-digest";

const DIGEST = /^sha256:[0-9a-f]{64}$/u;

export function observedControllerDigest(
	observation: Observation,
): string | undefined {
	if (DIGEST.test(observation.agentVersion)) return observation.agentVersion;
	const prefix = `${CONTROLLER_DIGEST_LABEL}=`;
	const label = observation.labels.find((l) => l.startsWith(prefix));
	const digest = label?.slice(prefix.length);
	return digest !== undefined && DIGEST.test(digest) ? digest : undefined;
}

// domain-view: what the realizer reads from the host's own fleet Observation (times as epoch ms).
type HostSelf = Readonly<{
	self: boolean;
	healthy: boolean;
	validUntilMs: number;
	sinceMs?: number | undefined;
	controllerDigest?: string | undefined;
	labels: readonly string[];
	platform?: Readonly<{ os: string; arch: string }> | undefined;
	totalSlots?: number | undefined;
	freeSlots: number;
}>;

function msOf(iso: string): number | undefined {
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : undefined;
}

function selfOf(observation: Observation | undefined): HostSelf | undefined {
	if (!observation) return undefined;
	return {
		self:
			observation.memberId !== "" &&
			observation.observerId === observation.memberId,
		healthy:
			observation.health === Health.REACHABLE && observation.ready !== false,
		validUntilMs: msOf(observation.validUntil) ?? 0,
		sinceMs: msOf(observation.since),
		controllerDigest: observedControllerDigest(observation),
		labels: observation.labels.filter(
			(l) => !l.startsWith(`${CONTROLLER_DIGEST_LABEL}=`),
		),
		platform: observation.platform,
		totalSlots: observation.capacity?.totalSlots,
		freeSlots: observation.capacity?.freeSlots ?? 0,
	};
}

export type RunnerHostAdvert = Observation;

/** One runner this host registered with GitHub, and its presence. */
export type RunnerHostRegistration = Readonly<{
	name: string;
	presence: GithubRunnerPresence;
}>;

/** What the host knows about its own work. */
export interface RunnerHostJobs {
	/** The host's leases (the worker's lease store). */
	leases(): Promise<readonly Lease[]>;
	/** Runners the host registered, with GitHub presence. */
	runners(): Promise<readonly RunnerHostRegistration[]>;
	observation(): Promise<Observation | undefined>;
	/** Stop admitting new jobs (the worker's drain mode). Running jobs are untouched. */
	pauseAdmission(): Promise<void>;
	/** Admit jobs again. */
	resumeAdmission(): Promise<void>;
}

/** Where a process-mode controller is in its supervisor's lifecycle. */
export type RunnerControllerProcessState =
	| "starting"
	| "running"
	| "stopping"
	| "stopped"
	| "exited"
	| "failed";

/** What the worker daemon's supervisor reports about the controller it runs. */
export type RunnerControllerProcessStatus = Readonly<{
	/** The release (`sha256:<hex>`) it runs or last ran; absent when it runs none. */
	digest?: string | undefined;
	state: RunnerControllerProcessState;
	/** The latest request generation the supervisor has acted on. */
	generation: number;
	pid?: number | undefined;
	/** When the current process was started (epoch ms). */
	startedAtMs?: number | undefined;
	reason?: string | undefined;
}>;

/**
 * The controller as a process the box worker daemon's supervisor runs
 * (`runner-controller-process.ts`): a release fetched and verified by digest,
 * swapped and restarted under the supervisor, read back from its status.
 */
export interface RunnerControllerProcess {
	/** Fetch the release `image` names and verify its bytes against the digest; idempotent. */
	stage(image: string): Promise<void>;
	/** The supervisor's own status, or undefined when no supervisor has reported. */
	status(): Promise<RunnerControllerProcessStatus | undefined>;
	/** Ask the supervisor to run the staged release `digest`, or none; returns the request generation. */
	run(digest: string | undefined): Promise<number>;
}

/**
 * The ports as a host wires them; a missing method is a typed refusal, not a
 * crash. A host whose controller runs as a container wires `containers`; a
 * host whose controller is a supervised process wires `process` instead.
 */
export type RunnerHostPorts = Readonly<{
	containers?: Partial<RunnerControllerContainers> | undefined;
	process?: Partial<RunnerControllerProcess> | undefined;
	jobs?: Partial<RunnerHostJobs> | undefined;
}>;

const CONTAINER_METHODS = [
	"create",
	"inspectImage",
	"isRunning",
	"list",
	"pull",
	"remove",
	"start",
	"stop",
] as const;
const PROCESS_METHODS = ["run", "stage", "status"] as const;
const JOB_METHODS = [
	"leases",
	"observation",
	"pauseAdmission",
	"resumeAdmission",
	"runners",
] as const;

/** The port methods a host has not wired (`containers.pull`, `jobs.leases`, ...). */
export function runnerHostInterfaceGaps(
	host: RunnerHostPorts,
): readonly string[] {
	const jobs: Partial<RunnerHostJobs> = host.jobs ?? {};
	const process = host.process;
	const containers: Partial<RunnerControllerContainers> = host.containers ?? {};
	const controller =
		process === undefined
			? CONTAINER_METHODS.filter(
					(name) => !(containers[name] instanceof Function),
				).map((name) => `containers.${name}`)
			: PROCESS_METHODS.filter(
					(name) => !(process[name] instanceof Function),
				).map((name) => `process.${name}`);
	return Object.freeze([
		...controller,
		...JOB_METHODS.filter((name) => !(jobs[name] instanceof Function)).map(
			(name) => `jobs.${name}`,
		),
	]);
}

/** The controller port a wired host has: its container engine or its supervised process. */
type ControllerPort =
	| Readonly<{ mode: "container"; containers: RunnerControllerContainers }>
	| Readonly<{ mode: "process"; process: RunnerControllerProcess }>;

type WiredHost = Readonly<{
	controller: ControllerPort;
	jobs: RunnerHostJobs;
}>;

function wired(host: RunnerHostPorts): WiredHost {
	const gaps = runnerHostInterfaceGaps(host);
	if (gaps.length > 0)
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`runner-host-interface-missing: this host has no ${gaps.join(", ")}; the runner-host realizer acts only through the worker's controller port (container driver or supervised process) and job ports, so wire them (packages/internal/providers/ci/gh-actions/README.md, Runner-host realizer) or run this host's upgrades by hand`,
			RUNNER_HOST_PRODUCT_ID,
		);
	// SAFETY: runnerHostInterfaceGaps checked every method of the wired ports above.
	const jobs = host.jobs as RunnerHostJobs;
	if (host.process !== undefined)
		return {
			// SAFETY: as above, for the process port.
			controller: {
				mode: "process",
				process: host.process as RunnerControllerProcess,
			},
			jobs,
		};
	return {
		// SAFETY: as above, for the container port.
		controller: {
			mode: "container",
			containers: host.containers as RunnerControllerContainers,
		},
		jobs,
	};
}

// ── Options and desired state ───────────────────────────────────────────────

export type RunnerHostRealizerOptions = Readonly<{
	hostId: string;
	/** A local runner keeps a registered runner; JIT hosts register per job. */
	hostKind: RunnerHostKind;
	host: RunnerHostPorts;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	pollIntervalMs?: number;
	/** Default drain deadline; `desired.drainDeadlineMs` overrides it per pass. */
	drainDeadlineMs?: number;
	verifyDeadlineMs?: number;
}>;

const Volume = z
	.object({
		source: z
			.string()
			.regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$|^\/[^:,]+$/u, "volume source"),
		target: z.string().regex(/^\/[^:,]+$/u, "volume target"),
		readonly: z.boolean().optional(),
	})
	.strict();

const ControllerConfig = z
	.object({
		command: z.array(z.string().min(1).max(4096)).max(64),
		env: z.record(
			z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/u, "env name"),
			z.string().max(4096),
		),
		volumes: z.array(Volume).max(16),
		memoryMb: z.number().int().min(512).optional(),
		runAsUser: z
			.string()
			.regex(/^[0-9]{1,10}(?::[0-9]{1,10})?$|^[a-z_][a-z0-9_-]{0,31}$/u)
			.optional(),
	})
	.strict();

const Desired = z
	.object({
		hostId: z.string().regex(HOST_ID, "host id"),
		image: z
			.string()
			.regex(IMAGE_BY_DIGEST, "an image reference pinned by @sha256 digest"),
		drainDeadlineMs: z
			.number()
			.int()
			.min(0)
			.max(MAX_DRAIN_DEADLINE_MS)
			.optional(),
		config: ControllerConfig.default({ command: [], env: {}, volumes: [] }),
	})
	.strict();

/** One controller mount, as the container driver takes it. */
type ControllerVolume = { source: string; target: string; readonly?: boolean };

/** A mount without an absent `readonly` key (JSON has no undefined). */
function volumeOf(volume: z.infer<typeof Volume>): ControllerVolume {
	const mount: ControllerVolume = {
		source: volume.source,
		target: volume.target,
	};
	if (volume.readonly !== undefined) mount.readonly = volume.readonly;
	return mount;
}

type DesiredController = z.infer<typeof Desired> &
	Readonly<{ repository: string; digest: string }>;

/** What a controller was launched with: the image reference and its config. */
type LaunchedSpec = Readonly<{
	image: string;
	config: DesiredController["config"];
}>;

function rejected(message: string): never {
	throw new ResolverError(
		"RESOLVER_PROVIDER_REJECTED",
		message,
		RUNNER_HOST_PRODUCT_ID,
	);
}

function parseRequest(raw: ResolveRequest, hostId: string): DesiredController {
	const request = parseResolveRequest(JSON.parse(JSON.stringify(raw)));
	const refusal = runnerHostProductRefusal(request.ref.productId);
	if (refusal) throw refusal;
	if (request.ref.slot !== "service")
		rejected(
			`runner-host-slot-unsupported: the runner controller is a service, not ${JSON.stringify(request.ref.slot)}`,
		);
	const parsed = Desired.safeParse(request.desired);
	if (!parsed.success)
		rejected(
			`runner-host-desired-invalid: ${parsed.error.issues
				.map(
					(issue) => `${issue.path.join(".") || "desired"}: ${issue.message}`,
				)
				.join("; ")}`,
		);
	if (parsed.data.hostId !== hostId)
		rejected(
			`runner-host-scope-mismatch: this agent realizes host ${JSON.stringify(hostId)}, not ${JSON.stringify(parsed.data.hostId)}`,
		);
	const match = IMAGE_BY_DIGEST.exec(parsed.data.image);
	const repository = match?.groups?.repository ?? "";
	const hex = match?.groups?.hex ?? "";
	return { ...parsed.data, repository, digest: `sha256:${hex}` };
}

// ── Observation ────────────────────────────────────────────────────────────

/**
 * One controller on the host, whichever way it runs: a container named by
 * its digest, or the supervised process at a release digest.
 */
type Controller = Readonly<{
	name: string;
	/** The container id, or `pid:<pid>` for a supervised process. */
	id: string;
	digest: string;
	running: boolean;
}>;

type HostSnapshot = Readonly<{
	controllers: readonly Controller[];
	running: readonly Controller[];
	inFlightJobs: number;
	busyRunners: number;
	onlineRunners: number;
	advert: HostSelf | undefined;
}>;

export const controllerContainerName = (digest: string): string =>
	`${RUNNER_CONTROLLER_CONTAINER_PREFIX}${digest.replace(/^sha256:/u, "")}`;

function controllerOf(container: DockerContainer): Controller | undefined {
	const name = container.name.replace(/^\//u, "");
	if (!name.startsWith(RUNNER_CONTROLLER_CONTAINER_PREFIX)) return undefined;
	const hex = name.slice(RUNNER_CONTROLLER_CONTAINER_PREFIX.length);
	return DIGEST_HEX.test(hex)
		? {
				name: container.name,
				id: container.containerId,
				digest: `sha256:${hex}`,
				running: container.state === "running",
			}
		: undefined;
}

/** States in which a supervised controller process still exists. */
const PROCESS_PRESENT = new Set<RunnerControllerProcessState>([
	"starting",
	"running",
	"stopping",
	"exited",
	"failed",
]);

/**
 * The supervised process as a controller. It counts as running only once the
 * supervisor has acted on `requested` (the generation this agent last asked
 * for), so a status written before the request is never read as its answer.
 */
function processControllerOf(
	status: RunnerControllerProcessStatus | undefined,
	requested: number,
): Controller | undefined {
	if (!status?.digest || !PROCESS_PRESENT.has(status.state)) return undefined;
	const hex = status.digest.replace(/^sha256:/u, "");
	if (!DIGEST_HEX.test(hex)) return undefined;
	return {
		name: controllerContainerName(status.digest),
		id: status.pid === undefined ? "pid:unknown" : `pid:${status.pid}`,
		digest: `sha256:${hex}`,
		running: status.state === "running" && status.generation >= requested,
	};
}

/** Jobs this host is carrying: active leases it has not handed to another runner. */
export function inFlightJobCount(
	leases: readonly Lease[],
	runners: readonly RunnerHostRegistration[],
): number {
	const leased = leases.filter(
		(lease) =>
			ACTIVE_STATES.has(lease.state) &&
			runnerCustody(lease.runnerName) !== "foreign",
	).length;
	const busy = runners.filter((runner) => runner.presence.busy).length;
	return Math.max(leased, busy);
}

async function listControllers(
	port: ControllerPort,
	requested: number,
): Promise<readonly Controller[]> {
	if (port.mode === "process") {
		const controller = processControllerOf(
			await port.process.status(),
			requested,
		);
		return controller ? [controller] : [];
	}
	return (await port.containers.list("hobo.ci/isolated=1")).flatMap(
		(container) => {
			const controller = controllerOf(container);
			return controller ? [controller] : [];
		},
	);
}

async function snapshot(host: WiredHost, requested = 0): Promise<HostSnapshot> {
	const [controllers, leases, runners, observation] = await Promise.all([
		listControllers(host.controller, requested),
		host.jobs.leases(),
		host.jobs.runners(),
		host.jobs.observation(),
	]);
	return {
		controllers,
		running: controllers.filter((controller) => controller.running),
		inFlightJobs: inFlightJobCount(leases, runners),
		busyRunners: runners.filter((runner) => runner.presence.busy).length,
		onlineRunners: runners.filter(
			(runner) => runner.presence.status === "online",
		).length,
		advert: selfOf(observation),
	};
}

/** Why the host is not yet observed serving `digest`; empty when it is. */
function servingGaps(
	snap: HostSnapshot,
	input: Readonly<{
		hostId: string;
		hostKind: RunnerHostKind;
		digest: string;
		nowMs: number;
		/** Set after a swap: the advert must come from the new controller. */
		startedAtMs?: number;
		/** A supervised process's advert must name its controller digest. */
		advertDigestRequired?: boolean;
	}>,
): readonly string[] {
	const gaps: string[] = [];
	const atTarget = snap.running.filter(
		(controller) => controller.digest === input.digest,
	);
	if (atTarget.length === 0)
		gaps.push(`no controller running at ${input.digest}`);
	if (snap.running.length > atTarget.length)
		gaps.push(
			`another controller is running (${snap.running
				.filter((controller) => controller.digest !== input.digest)
				.map((controller) => controller.digest)
				.join(", ")})`,
		);
	if (input.hostKind === "developer-device" && snap.onlineRunners === 0)
		gaps.push("no registered runner is online");
	const advert = snap.advert;
	if (!advert) gaps.push("no fleet observation");
	else {
		if (!advert.self) gaps.push("the fleet observation is not the host's own");
		if (advert.validUntilMs <= input.nowMs)
			gaps.push("the fleet observation expired");
		if (!advert.healthy) gaps.push("the fleet observation is not healthy");
		if (
			advert.controllerDigest !== undefined &&
			advert.controllerDigest !== input.digest
		)
			gaps.push(`the fleet observation is at ${advert.controllerDigest}`);
		if (input.advertDigestRequired && advert.controllerDigest === undefined)
			gaps.push("the fleet observation names no controller digest");
		if (
			input.startedAtMs !== undefined &&
			advert.controllerDigest === undefined &&
			(advert.sinceMs === undefined || advert.sinceMs < input.startedAtMs)
		)
			gaps.push("the fleet observation predates the new controller");
	}
	return gaps;
}

/** The advert as a resolver outcome reports it. */
type RunnerHostObservationOutputs = {
	healthy: boolean;
	validUntilMs: number;
	sinceMs?: number;
	controllerDigest?: string;
	/** The runner labels the advert says this host serves. */
	labels: string[];
};
/** Observed facts that only narrow placement. */
type RunnerHostClaims = { platform?: string; capacity?: string };
/** A runner-host resolver outcome's `outputs`. */
type RunnerHostOutputs = {
	hostId: string;
	controllerDigest: string;
	containerName: string;
	containerId: string;
	image: string;
	inFlightJobs: number;
	busyRunners: number;
	onlineRunners: number;
	/** Observed serving at `controllerDigest` (no serving gaps). */
	serving: boolean;
	claims: RunnerHostClaims;
	retained: string[];
	freeSlots?: number;
	observation?: RunnerHostObservationOutputs;
};

function outcome(
	action: ResolveOutcome["action"],
	hostId: string,
	desired: Pick<DesiredController, "repository">,
	controller: Controller,
	snap: HostSnapshot,
	serving: boolean,
	diagnostics: readonly string[],
): ResolveOutcome {
	const advert = snap.advert;
	const claims: RunnerHostClaims = {};
	const outputs: RunnerHostOutputs = {
		hostId,
		controllerDigest: controller.digest,
		containerName: controller.name,
		containerId: controller.id,
		image: `${desired.repository}@${controller.digest}`,
		inFlightJobs: snap.inFlightJobs,
		busyRunners: snap.busyRunners,
		onlineRunners: snap.onlineRunners,
		serving,
		claims,
		retained: [...RUNNER_HOST_RETAINED_FIELDS],
	};
	if (advert) {
		if (advert.platform)
			claims.platform = `${advert.platform.os}/${advert.platform.arch}`;
		const totalSlots = advert.totalSlots ?? advert.freeSlots;
		claims.capacity = String(Math.max(0, Math.floor(totalSlots)));
		outputs.freeSlots = Math.max(0, Math.floor(advert.freeSlots));
		const observed: RunnerHostObservationOutputs = {
			healthy: advert.healthy,
			validUntilMs: advert.validUntilMs,
			labels: [...advert.labels],
		};
		if (advert.sinceMs !== undefined) observed.sinceMs = advert.sinceMs;
		if (advert.controllerDigest !== undefined)
			observed.controllerDigest = advert.controllerDigest;
		outputs.observation = observed;
	}
	return parseResolveOutcome({
		contract: RESOLVER_CONTRACT,
		action,
		physicalId: `${RUNNER_FLEET_YARD}/${hostId}/controller`,
		outputs,
		diagnostics: [...diagnostics],
	});
}

/**
 * A supervised controller process runs its release as the daemon's
 * supervisor starts it: there is no container command, env, mount, memory
 * limit or user to set, so a request that sets one is refused rather than
 * silently ignored.
 */
function processConfigRefusal(desired: DesiredController): void {
	const { config } = desired;
	const set = [
		...(config.command.length > 0 ? ["command"] : []),
		...(Object.keys(config.env).length > 0 ? ["env"] : []),
		...(config.volumes.length > 0 ? ["volumes"] : []),
		...(config.memoryMb === undefined ? [] : ["memoryMb"]),
		...(config.runAsUser === undefined ? [] : ["runAsUser"]),
	];
	if (set.length > 0)
		rejected(
			`runner-host-config-unsupported: this host's controller is a supervised process, which takes no container ${set.join(", ")}; drop them from the request or run the controller as a container`,
		);
}

// ── The resolver ───────────────────────────────────────────────────────────

/**
 * The runner-host realizer for one host. The composition registers it for the
 * runner fleet's Camps (`RUNNER_HOST_REALIZER_BINDING`); the host ports are
 * checked on every call, so a host without them refuses with a typed
 * `RESOLVER_PRODUCT_UNSUPPORTED` naming what is missing.
 */
export function createRunnerHostResolver(
	options: RunnerHostRealizerOptions,
): ResourceResolver {
	if (!HOST_ID.test(options.hostId))
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`runner-host-id-invalid: ${JSON.stringify(options.hostId)} is not a runner host id (lowercase device name)`,
			RUNNER_HOST_PRODUCT_ID,
		);
	const hostId = options.hostId;
	const now = options.now ?? Date.now;
	const sleep =
		options.sleep ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const verifyMs = options.verifyDeadlineMs ?? DEFAULT_VERIFY_DEADLINE_MS;
	/**
	 * The latest request generation this agent gave a supervised controller
	 * process; a status that has not caught up with it is not its answer.
	 */
	let requested = 0;
	const observe = (host: WiredHost) => snapshot(host, requested);

	/** Poll until `probe` answers or the deadline passes. */
	async function until<T>(
		deadlineMs: number,
		probe: () => Promise<T | undefined>,
	): Promise<T | undefined> {
		const end = now() + deadlineMs;
		for (;;) {
			const answer = await probe();
			if (answer !== undefined) return answer;
			if (now() >= end) return undefined;
			await sleep(pollMs);
		}
	}

	/** Run `work` with admission closed; admission reopens on every exit. */
	async function withAdmissionClosed<T>(
		host: WiredHost,
		work: () => Promise<T>,
	): Promise<T> {
		await host.jobs.pauseAdmission();
		let result: T;
		try {
			result = await work();
		} catch (error) {
			// The work's error is the one to report; a failed reopen must not hide it.
			await host.jobs.resumeAdmission().catch(() => undefined);
			throw error;
		}
		await host.jobs.resumeAdmission();
		return result;
	}

	/** With admission closed: wait for in-flight jobs; refuse at the deadline. */
	async function waitForDrain(
		host: WiredHost,
		deadlineMs: number,
	): Promise<void> {
		const drained = await until(deadlineMs, async () => {
			const snap = await observe(host);
			return snap.inFlightJobs === 0 ? snap : undefined;
		});
		if (drained) return;
		const left = (await observe(host)).inFlightJobs;
		rejected(
			`runner-host-drain-deadline: ${left} job(s) still in flight after ${deadlineMs} ms; admission is reopened and the controller is unchanged (no job is cancelled); a later pass retries`,
		);
	}

	/** Specs this agent launched, by digest, so a rollback restores what ran. */
	const launched = new Map<string, LaunchedSpec>();

	/** Stop and remove a controller; observe that it is gone. */
	async function retire(host: WiredHost, controller: Controller) {
		const port = host.controller;
		if (port.mode === "process") {
			// The supervisor stops its child; the status says when it has.
			const generation = await port.process.run(undefined);
			requested = Math.max(requested, generation);
			const stopped = await until(verifyMs, async () => {
				const status = await port.process.status();
				return status !== undefined &&
					status.generation >= generation &&
					processControllerOf(status, generation) === undefined
					? status
					: undefined;
			});
			if (!stopped) {
				// The supervisor may still be stopping the child (its stop
				// deadline can outlast this wait). The stop request must not
				// outlive this refusal, or the host is left with no controller
				// once the supervisor finishes: ask for the controller it ran.
				let restore = `asked the supervisor to run ${controller.digest} again`;
				if (controller.running)
					try {
						requested = Math.max(
							requested,
							await port.process.run(controller.digest),
						);
					} catch (error) {
						restore = `could not ask the supervisor to run ${controller.digest} again (${error instanceof Error ? error.message : "unknown"})`;
					}
				else restore = "it was not running, so nothing is restarted";
				rejected(
					`runner-host-retire-unobserved: the supervisor did not report controller ${controller.name} stopped within ${verifyMs} ms; ${restore}`,
				);
			}
		} else {
			if (controller.running)
				await port.containers.stop(controller.name, controller.id);
			try {
				await port.containers.remove(controller.name, controller.id);
			} catch {
				// The driver creates with --rm, so a stopped controller may already
				// be gone; the listing below decides.
			}
		}
		const still = (await observe(host)).controllers.some(
			(other) => other.id === controller.id,
		);
		if (still)
			rejected(
				`runner-host-retire-unobserved: controller ${controller.name} is still present after stop and remove`,
			);
	}

	/** Fetch the target: pull and inspect the image, or stage the verified release. */
	async function prepare(host: WiredHost, image: string): Promise<void> {
		const port = host.controller;
		if (port.mode === "process") await port.process.stage(image);
		else {
			await port.containers.pull(image);
			await port.containers.inspectImage(image);
		}
	}

	async function launch(
		host: WiredHost,
		image: string,
		digest: string,
		config: DesiredController["config"],
	): Promise<number> {
		const port = host.controller;
		if (port.mode === "process") {
			// Staging is idempotent by digest: a release the supervisor already
			// ran (a rollback target) is verified again, not fetched again.
			await port.process.stage(image);
			const startedAtMs = now();
			requested = Math.max(requested, await port.process.run(digest));
			launched.set(digest, { image, config });
			return startedAtMs;
		}
		const spec: IsolatedContainerSpec = {
			name: controllerContainerName(digest),
			image,
			timeoutMs: CONTROLLER_TIMEOUT_MS,
			env: { ...config.env },
			command: [...config.command],
			...(config.runAsUser === undefined
				? undefined
				: { runAsUser: config.runAsUser }),
			...(config.memoryMb === undefined
				? undefined
				: { memoryMb: config.memoryMb }),
			volumes: config.volumes.map(volumeOf),
		};
		const startedAtMs = now();
		const handle = await port.containers.create(spec);
		await port.containers.start(handle.name, handle.containerId);
		launched.set(digest, { image, config });
		return startedAtMs;
	}

	/** Whether the controller is still alive at the moment of the check. */
	async function alive(host: WiredHost, controller: Controller) {
		const port = host.controller;
		if (port.mode === "container")
			return port.containers.isRunning(controller.name, controller.id);
		const status = await port.process.status();
		return (
			processControllerOf(status, requested)?.running === true &&
			status?.digest === controller.digest
		);
	}

	async function verify(
		host: WiredHost,
		digest: string,
		startedAtMs: number | undefined,
	): Promise<Readonly<{ snap?: HostSnapshot; gaps: readonly string[] }>> {
		let gaps: readonly string[] = [];
		const snap = await until(verifyMs, async () => {
			const observed = await observe(host);
			gaps = servingGaps(observed, {
				hostId,
				hostKind: options.hostKind,
				digest,
				nowMs: now(),
				advertDigestRequired: host.controller.mode === "process",
				...(startedAtMs === undefined ? undefined : { startedAtMs }),
			});
			const live = observed.running.find(
				(controller) => controller.digest === digest,
			);
			if (gaps.length === 0 && live && !(await alive(host, live)))
				gaps = ["the controller is not running"];
			return gaps.length === 0 ? observed : undefined;
		});
		return snap ? { snap, gaps: [] } : { gaps };
	}

	/**
	 * With admission closed: retire the failed controller and relaunch the
	 * previous digest. Returns when it was started; refuses when it must not
	 * or could not be.
	 */
	async function restorePrevious(
		host: WiredHost,
		desired: DesiredController,
		previous: Controller | undefined,
		why: string,
	): Promise<Readonly<{ startedAtMs: number; source: string }>> {
		const snap = await observe(host);
		if (snap.inFlightJobs > 0)
			rejected(
				`runner-host-verify-failed: ${why}; the new controller already holds ${snap.inFlightJobs} job(s), so it is left serving rather than stopped; a later pass re-verifies`,
			);
		for (const controller of snap.controllers)
			if (controller.digest === desired.digest) await retire(host, controller);
		if (
			previous &&
			snap.running.some((controller) => controller.digest === previous.digest)
		)
			rejected(
				`runner-host-swap-failed: ${why}; the previous controller ${previous.digest} never stopped and is still serving`,
			);
		if (!previous)
			rejected(
				`runner-host-verify-failed: ${why}; there was no previous controller to restore, so the host has none`,
			);
		const known = launched.get(previous.digest);
		const spec: LaunchedSpec = known ?? {
			image: `${desired.repository}@${previous.digest}`,
			config: desired.config,
		};
		const source = known
			? "the spec this agent last launched it with"
			: "this release's repository and config (this agent never launched it, so its own spec is unknown)";
		try {
			const startedAtMs = await launch(
				host,
				spec.image,
				previous.digest,
				spec.config,
			);
			return { startedAtMs, source };
		} catch (error) {
			return rejected(
				`runner-host-rollback-failed: ${why}; relaunching the previous controller ${previous.digest} with ${source} failed (${error instanceof Error ? error.message : "unknown"}), so the host has no controller; admission is reopened; restore it by hand or run a later pass`,
			);
		}
	}

	/**
	 * Undo a failed swap without cancelling anything; always throws. `held`
	 * is a restore already done while the caller had admission closed;
	 * otherwise it is done here under a closed admission. Verification runs
	 * with admission open: a controller that admits nothing never advertises
	 * healthy.
	 */
	async function rollback(
		host: WiredHost,
		desired: DesiredController,
		previous: Controller | undefined,
		why: string,
		held?: Readonly<{ startedAtMs: number; source: string }>,
	): Promise<never> {
		const { startedAtMs, source } =
			held ??
			(await withAdmissionClosed(host, () =>
				restorePrevious(host, desired, previous, why),
			));
		const digest = previous?.digest ?? desired.digest;
		const restored = await verify(host, digest, startedAtMs);
		return rejected(
			restored.snap
				? `runner-host-verify-failed: ${why}; restored and observed the previous controller ${digest} (relaunched with ${source})`
				: `runner-host-rollback-unobserved: ${why}; restored the previous controller ${digest} with ${source} but it is not yet observed serving (${restored.gaps.join("; ")})`,
		);
	}

	const resolver: ResourceResolver = {
		providerId: RUNNER_HOST_PROVIDER_ID,
		productId: RUNNER_HOST_PRODUCT_ID,
		directives: RUNNER_HOST_DIRECTIVES,

		async reconcile(raw: ResolveRequest, _transport: HttpTransport) {
			const desired = parseRequest(raw, hostId);
			const host = wired(options.host);
			if (host.controller.mode === "process") processConfigRefusal(desired);
			const before = await observe(host);
			if (before.running.length > 1)
				rejected(
					`runner-host-ambiguous: ${before.running.length} controllers are running (${before.running.map((controller) => controller.digest).join(", ")}); stop all but one by hand, a realizer never guesses which one holds jobs`,
				);
			const previous = before.running[0];

			if (previous?.digest === desired.digest) {
				const observed = await verify(host, desired.digest, undefined);
				if (!observed.snap)
					rejected(
						`runner-host-target-unobserved: the controller runs ${desired.digest} but is not observed serving (${observed.gaps.join("; ")})`,
					);
				return outcome("noop", hostId, desired, previous, observed.snap, true, [
					`controller already at ${desired.digest}; observed serving`,
				]);
			}

			try {
				await prepare(host, desired.image);
			} catch (error) {
				rejected(
					host.controller.mode === "process"
						? `runner-host-stage-failed: the release ${desired.image} could not be fetched or did not verify against its digest (${error instanceof Error ? error.message : "unknown"}); the host keeps ${previous?.digest ?? "no controller"}`
						: `runner-host-pull-failed: ${desired.image} could not be pulled or inspected (${error instanceof Error ? error.message : "unknown"}); the host keeps ${previous?.digest ?? "no controller"}`,
				);
			}

			const drainMs =
				desired.drainDeadlineMs ??
				options.drainDeadlineMs ??
				DEFAULT_DRAIN_DEADLINE_MS;
			// Drain, swap and (on a failed swap) restore all run with admission
			// closed; it reopens on every exit, refusals and port errors included.
			const swap = await withAdmissionClosed(host, async () => {
				await waitForDrain(host, drainMs);
				try {
					// Stopped controllers left behind by an earlier pass go too.
					for (const controller of (await observe(host)).controllers)
						await retire(host, controller);
					const startedAtMs = await launch(
						host,
						desired.image,
						desired.digest,
						desired.config,
					);
					return { swapped: true, startedAtMs } as const;
				} catch (error) {
					const why = `the swap to ${desired.digest} failed (${error instanceof Error ? error.message : "unknown"})`;
					const restored = await restorePrevious(host, desired, previous, why);
					return { swapped: false, why, restored } as const;
				}
			});
			if (!swap.swapped)
				return rollback(host, desired, previous, swap.why, swap.restored);
			const { startedAtMs } = swap;
			const observed = await verify(host, desired.digest, startedAtMs);
			if (!observed.snap)
				return rollback(
					host,
					desired,
					previous,
					`${desired.digest} was not observed serving (${observed.gaps.join("; ")})`,
				);
			const live = observed.snap.running.find(
				(controller) => controller.digest === desired.digest,
			);
			if (!live) return rejected("runner-host-target-unobserved");
			return outcome(
				previous ? "update" : "create",
				hostId,
				desired,
				live,
				observed.snap,
				true,
				[
					previous
						? `controller ${previous.digest} -> ${desired.digest}; drained, swapped, observed serving`
						: `controller ${desired.digest} started; observed serving`,
				],
			);
		},

		async read(raw: ResolveRequest, _transport: HttpTransport) {
			const desired = parseRequest(raw, hostId);
			const host = wired(options.host);
			const snap = await observe(host);
			const live = snap.running[0];
			if (!live) return undefined;
			const gaps = servingGaps(snap, {
				hostId,
				hostKind: options.hostKind,
				digest: live.digest,
				nowMs: now(),
				advertDigestRequired: host.controller.mode === "process",
			});
			return outcome("noop", hostId, desired, live, snap, gaps.length === 0, [
				...(snap.running.length > 1
					? [`${snap.running.length} controllers are running`]
					: []),
				...(gaps.length === 0
					? [`controller ${live.digest} observed serving`]
					: [`controller ${live.digest} not serving: ${gaps.join("; ")}`]),
			]);
		},

		async delete(raw: ResolveRequest, _transport: HttpTransport) {
			const desired = parseRequest(raw, hostId);
			const host = wired(options.host);
			await withAdmissionClosed(host, async () => {
				await waitForDrain(
					host,
					desired.drainDeadlineMs ??
						options.drainDeadlineMs ??
						DEFAULT_DRAIN_DEADLINE_MS,
				);
				for (const controller of (await observe(host)).controllers)
					await retire(host, controller);
			});
		},
	};
	return Object.freeze(resolver);
}

/** The registry the hobo composition registers on a runner host's agent. */
export function runnerHostResolverRegistry(options: RunnerHostRealizerOptions) {
	return createResolverRegistry([createRunnerHostResolver(options)]);
}

// ── Camp binding ───────────────────────────────────────────────────────────

/**
 * Which Camps resolve to this realizer: every Camp of the runner fleet Yard,
 * `hobo-ci-runners/<host id>`, in the `hobo-ci-runner-fleet` Camp set.
 */
export const RUNNER_HOST_REALIZER_BINDING = Object.freeze({
	providerId: RUNNER_HOST_PROVIDER_ID,
	productId: RUNNER_HOST_PRODUCT_ID,
	bindle: RUNNER_FLEET_BINDLE,
	campSet: RUNNER_FLEET_CAMP_SET,
	yard: RUNNER_FLEET_YARD,
	slot: "service",
	logicalId: "runner-controller",
} as const);

/** The host id a runner fleet Camp names, or undefined for any other Camp. */
export function runnerHostIdForCamp(campId: string): string | undefined {
	const prefix = `${RUNNER_FLEET_YARD}/`;
	if (!campId.startsWith(prefix)) return undefined;
	const hostId = campId.slice(prefix.length);
	return HOST_ID.test(hostId) ? hostId : undefined;
}

/**
 * The resolve request for one runner fleet Camp and one image digest, as the
 * composition builds it from a resolved Set. Refuses a Camp outside the fleet.
 */
export function runnerHostResolveRequest(
	input: Readonly<{
		campId: string;
		image: string;
		credentialRef: string;
		config?: z.input<typeof ControllerConfig>;
		drainDeadlineMs?: number;
	}>,
): ResolveRequest {
	const hostId = runnerHostIdForCamp(input.campId);
	if (hostId === undefined)
		throw new ResolverError(
			"RESOLVER_PRODUCT_UNSUPPORTED",
			`runner-host-camp-unbound: Camp ${JSON.stringify(input.campId)} is not in the ${RUNNER_FLEET_YARD} Yard`,
			RUNNER_HOST_PRODUCT_ID,
		);
	return parseResolveRequest({
		ref: {
			slot: RUNNER_HOST_REALIZER_BINDING.slot,
			productId: RUNNER_HOST_PRODUCT_ID,
			logicalId: RUNNER_HOST_REALIZER_BINDING.logicalId,
		},
		desired: {
			hostId,
			image: input.image,
			...(input.drainDeadlineMs === undefined
				? undefined
				: { drainDeadlineMs: input.drainDeadlineMs }),
			...(input.config === undefined
				? undefined
				: {
						config: {
							command: [...(input.config.command ?? [])],
							env: { ...input.config.env },
							volumes: (input.config.volumes ?? []).map(volumeOf),
							...(input.config.memoryMb === undefined
								? undefined
								: { memoryMb: input.config.memoryMb }),
							...(input.config.runAsUser === undefined
								? undefined
								: { runAsUser: input.config.runAsUser }),
						},
					}),
		},
		credentialRef: input.credentialRef,
	});
}

// domain-view: the reconcile observation parts (protobuf JSON of cd.proto ResourceObservation and CampClaimRecord).
export type RunnerHostCampReport = Readonly<{
	resource: Readonly<{
		resource: string;
		physicalId: string;
		healthy: boolean;
		kind: string;
		attributes: Readonly<Record<string, string>>;
		retained: readonly string[];
	}>;
	claims: readonly Readonly<{
		name: string;
		value: string;
		reportedBy: string;
		observedAt: string;
	}>[];
}>;

export const RUNNER_HOST_HEALTH_CLAIMS = Object.freeze({
	advert: "hobo.ci/observation",
	validUntil: "hobo.ci/observation-valid-until",
	/** `true` only when the controller is observed serving and the advert is fresh and healthy. */
	ready: "hobo.ci/runner-host-ready",
} as const);

type AdvertState = "fresh" | "expired" | "missing";

type ClaimJson = Readonly<{ name: string; value: string }>;

type ParsedAdvert = Readonly<{
	healthy: boolean;
	validUntilMs: number;
	labels: readonly string[];
}>;

/** The advert part of an outcome's outputs (`RunnerHostAdvertOutputs`). */
const AdvertOutputs = z.object({
	healthy: z.boolean(),
	validUntilMs: z.number().finite(),
	labels: z.array(z.string()).default([]),
});

/** The advert part of an outcome's outputs, parsed; undefined when absent or malformed. */
function advertOutputs(
	value: ResolveOutcome["outputs"][string] | undefined,
): ParsedAdvert | undefined {
	const parsed = AdvertOutputs.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/**
 * Health evidence as claims: what the host's own advert says (fresh, expired
 * or missing, and until when), whether the host is ready (serving and a fresh
 * healthy advert), and while the advert is fresh the runner labels it serves.
 * Plain claims, so they ride the reconcile observation to the Station, which
 * turns them into inventory conditions (`runnerHostHealthConditions`).
 */
function healthClaims(
	advert: ParsedAdvert | undefined,
	serving: boolean,
	nowMs: number,
): readonly ClaimJson[] {
	const state: AdvertState =
		advert === undefined
			? "missing"
			: advert.validUntilMs <= nowMs
				? "expired"
				: "fresh";
	const ready = serving && state === "fresh" && advert?.healthy === true;
	return [
		...(state === "fresh" && advert ? servedLabelClaims(advert.labels) : []),
		{ name: RUNNER_HOST_HEALTH_CLAIMS.advert, value: state },
		...(advert
			? [
					{
						name: RUNNER_HOST_HEALTH_CLAIMS.validUntil,
						value: new Date(advert.validUntilMs).toISOString(),
					},
				]
			: []),
		{ name: RUNNER_HOST_HEALTH_CLAIMS.ready, value: String(ready) },
	];
}

/**
 * What a resolver outcome says in a CD reconcile observation: one resource
 * (the controller, its digest, retained job counts), the observed claims
 * (platform, capacity) and the host's health claims
 * (`RUNNER_HOST_HEALTH_CLAIMS` and served labels). Plain protobuf JSON, so the
 * composition that owns `@hobo/cd` builds the record; this package does not
 * depend on it.
 */
export function runnerHostCampReport(
	outcome: ResolveOutcome,
	nowMs: number,
): RunnerHostCampReport {
	const outputs = outcome.outputs;
	const attribute = (key: string) => {
		const value = outputs[key];
		return value === undefined || value === null ? "" : String(value);
	};
	const claimBag = outputs.claims;
	const claims =
		claimBag !== null &&
		claimBag !== undefined &&
		!Array.isArray(claimBag) &&
		claimBag instanceof Object
			? Object.entries(claimBag).map(([name, value]) => ({
					name,
					value: String(value),
				}))
			: [];
	const observedAt = new Date(nowMs).toISOString();
	// Typed, never parsed from diagnostic text: absent or not `true` is unhealthy.
	const serving = outputs.serving === true;
	const reportedBy = `runner-host:${attribute("hostId")}`;
	return Object.freeze({
		resource: Object.freeze({
			resource: RUNNER_HOST_REALIZER_BINDING.logicalId,
			physicalId: outcome.physicalId,
			healthy: serving,
			kind: RUNNER_HOST_PRODUCT_ID,
			attributes: Object.freeze({
				controllerDigest: attribute("controllerDigest"),
				image: attribute("image"),
				busyRunners: attribute("busyRunners"),
				inFlightJobs: attribute("inFlightJobs"),
				onlineRunners: attribute("onlineRunners"),
				freeSlots: attribute("freeSlots"),
			}),
			retained: RUNNER_HOST_RETAINED_FIELDS,
		}),
		claims: Object.freeze(
			[
				...claims,
				...healthClaims(advertOutputs(outputs.observation), serving, nowMs),
			].map((claim) => Object.freeze({ ...claim, reportedBy, observedAt })),
		),
	});
}

/** The report for a host with no controller at all: nothing serving, advert missing. */
export function runnerHostAbsentReport(
	hostId: string,
	nowMs: number,
): RunnerHostCampReport {
	const observedAt = new Date(nowMs).toISOString();
	return Object.freeze({
		resource: Object.freeze({
			resource: RUNNER_HOST_REALIZER_BINDING.logicalId,
			physicalId: `${RUNNER_FLEET_YARD}/${hostId}/controller`,
			healthy: false,
			kind: RUNNER_HOST_PRODUCT_ID,
			attributes: Object.freeze({}),
			retained: RUNNER_HOST_RETAINED_FIELDS,
		}),
		claims: Object.freeze(
			healthClaims(undefined, false, nowMs).map((claim) =>
				Object.freeze({
					...claim,
					reportedBy: `runner-host:${hostId}`,
					observedAt,
				}),
			),
		),
	});
}

type HealthConditionType =
	| "CAMP_CONDITION_TYPE_REACHABLE"
	| "CAMP_CONDITION_TYPE_LEASED"
	| "CAMP_CONDITION_TYPE_READY";
type HealthConditionStatus =
	| "CONDITION_STATUS_TRUE"
	| "CONDITION_STATUS_FALSE"
	| "CONDITION_STATUS_UNKNOWN";

// domain-view: CampInventory.observe conditions from the health source (protobuf JSON of cd.proto CampConditionRecord).
export type RunnerHostHealth = Readonly<{
	/** The advert as the Station reads it at its own clock. */
	advert: AdvertState;
	conditions: readonly Readonly<{
		type: HealthConditionType;
		status: HealthConditionStatus;
		source: "SIGNAL_SOURCE_HEALTH_SOURCE";
		reason: string;
	}>[];
}>;

function healthCondition(
	type: HealthConditionType,
	status: HealthConditionStatus,
	reason: string,
) {
	return Object.freeze({
		type,
		status,
		source: "SIGNAL_SOURCE_HEALTH_SOURCE" as const,
		reason,
	});
}

export function runnerHostHealthConditions(
	claims: readonly ClaimJson[],
	nowMs: number,
): RunnerHostHealth {
	const value = (name: string) =>
		claims.find((claim) => claim.name === name)?.value;
	const until = Date.parse(value(RUNNER_HOST_HEALTH_CLAIMS.validUntil) ?? "");
	const reported = value(RUNNER_HOST_HEALTH_CLAIMS.advert);
	const advert: AdvertState =
		reported !== "fresh" && reported !== "expired"
			? "missing"
			: reported === "expired" || !Number.isFinite(until) || until <= nowMs
				? "expired"
				: "fresh";
	if (advert === "missing")
		return Object.freeze({
			advert,
			conditions: Object.freeze([
				healthCondition(
					"CAMP_CONDITION_TYPE_REACHABLE",
					"CONDITION_STATUS_UNKNOWN",
					"observation-missing",
				),
				healthCondition(
					"CAMP_CONDITION_TYPE_LEASED",
					"CONDITION_STATUS_UNKNOWN",
					"observation-missing",
				),
				healthCondition(
					"CAMP_CONDITION_TYPE_READY",
					"CONDITION_STATUS_UNKNOWN",
					"observation-missing",
				),
			]),
		});
	if (advert === "expired")
		return Object.freeze({
			advert,
			conditions: Object.freeze([
				healthCondition(
					"CAMP_CONDITION_TYPE_REACHABLE",
					"CONDITION_STATUS_FALSE",
					"observation-expired",
				),
				healthCondition(
					"CAMP_CONDITION_TYPE_LEASED",
					"CONDITION_STATUS_FALSE",
					"observation-validity-expired",
				),
				healthCondition(
					"CAMP_CONDITION_TYPE_READY",
					"CONDITION_STATUS_FALSE",
					"observation-expired",
				),
			]),
		});
	return Object.freeze({
		advert,
		conditions: Object.freeze([
			healthCondition(
				"CAMP_CONDITION_TYPE_REACHABLE",
				"CONDITION_STATUS_TRUE",
				"observation-fresh",
			),
			healthCondition(
				"CAMP_CONDITION_TYPE_LEASED",
				"CONDITION_STATUS_TRUE",
				`observation-valid-until:${new Date(until).toISOString()}`,
			),
			value(RUNNER_HOST_HEALTH_CLAIMS.ready) === "true"
				? healthCondition(
						"CAMP_CONDITION_TYPE_READY",
						"CONDITION_STATUS_TRUE",
						"runner-host-healthy",
					)
				: healthCondition(
						"CAMP_CONDITION_TYPE_READY",
						"CONDITION_STATUS_FALSE",
						"runner-host-draining-or-pressured",
					),
		]),
	});
}
