import { z } from "zod";
import type { GithubTransport } from "../github.js";
import {
	ROUTING_SLIP_CLASSES,
	ROUTING_SLIP_HEARTBEAT_MS,
	ROUTING_SLIP_LIFETIME_MS,
	ROUTING_SLIP_REF,
	type RoutingSlipClassName,
	type RoutingSlipRoute,
	routingSlipJson,
} from "../routing-slip.js";
import type { RunnerRouting } from "../runner-routing.js";
import type { RepositoryRunnersView } from "./routing-slip-decision.js";

export const ROUTING_SLIP_WRITES_PER_MINUTE = 20;
export const ROUTING_SLIP_WRITES_PER_HOUR = 300;
export const ROUTING_SLIP_REFUSED_BACKOFF_MS = 10 * 60_000;
export const ROUTING_SLIP_SAMPLE_MS = 10_000;
export const ROUTING_SLIP_PASS_DEADLINE_MS = 60_000;
export const ROUTING_SLIP_REQUEST_TIMEOUT_MS = 20_000;
export const ROUTING_SLIP_STATE_LOG_MS = 10 * 60_000;
// public-contract: the one file of the tree under refs/hobo/routing-slip (ADR-0181).
export const ROUTING_SLIP_TREE_PATH = "README.md";
// public-contract: that file's text, the same on every box so the tree is reused.
export const ROUTING_SLIP_TREE_CONTENT =
	"This ref holds HoBo's routing slip (ADR-0181). The slip is the commit message.\n";

export type RoutingSlipClasses = Readonly<{
	pr: RoutingSlipRoute;
	fork: RoutingSlipRoute;
	trunk: RoutingSlipRoute;
}>;

export type RoutingSlipDecisionInput = Readonly<{
	policy: Pick<RunnerRouting, "pin" | "labels">;

	served: ReadonlySet<string>;
	refused: ReadonlySet<string>;
	stalled: ReadonlySet<string>;
	full: ReadonlySet<string>;
}>;

export function decideRoutingSlipClasses(
	input: RoutingSlipDecisionInput,
): RoutingSlipClasses {
	const { policy } = input;
	const route = (name: RoutingSlipClassName): RoutingSlipRoute => {
		const label = name === "trunk" ? policy.labels.trunk : policy.labels.fleet;
		if (policy.pin !== "auto") {
			if (policy.pin === "local" && name === "fork")
				return { runner: "", tier: "refused", reason: "local-pin-on-fork" };
			return {
				runner: policy.pin === "fleet" ? label : policy.labels[policy.pin],
				tier: policy.pin,
				reason: "pinned",
			};
		}
		const refusedFor = !input.served.has(label)
			? "no-node"
			: input.stalled.has(label)
				? "stalled"
				: input.refused.has(label)
					? "no-capacity"
					: undefined;
		if (refusedFor) return { runner: "", tier: "refused", reason: refusedFor };
		return {
			runner: label,
			tier: "fleet",
			reason: input.full.has(label) ? "fleet-busy" : "fleet-open",
		};
	};
	return {
		pr: route("pr"),
		fork: route("fork"),
		trunk: route("trunk"),
	};
}

export type StallWatchLease = Readonly<{
	id: string;
	label: string;
	waiting: boolean;
	started: boolean;
	assignedAtMs: number;
}>;

export function createRoutingStallWatch(options: {
	stallMs: number;
	startedAtMs: number;
}) {
	const seenStarted = new Set<string>();
	const lastStartMs = new Map<string, number>();
	return {
		observe(nowMs: number, leases: readonly StallWatchLease[]): Set<string> {
			for (const lease of leases)
				if (lease.started && !seenStarted.has(lease.id)) {
					seenStarted.add(lease.id);
					lastStartMs.set(lease.label, nowMs);
				}
			const live = new Set(leases.map((lease) => lease.id));
			for (const id of seenStarted) if (!live.has(id)) seenStarted.delete(id);
			const stalled = new Set<string>();
			for (const lease of leases) {
				if (!lease.waiting) continue;
				const since = lastStartMs.get(lease.label) ?? options.startedAtMs;
				if (
					nowMs - lease.assignedAtMs >= options.stallMs &&
					nowMs - since >= options.stallMs
				)
					stalled.add(lease.label);
			}
			return stalled;
		},
	};
}

export function createRoutingSlipBudget(
	options: {
		perMinute?: number | undefined;
		perHour?: number | undefined;
	} = {},
) {
	const perMinute = options.perMinute ?? ROUTING_SLIP_WRITES_PER_MINUTE;
	const perHour = options.perHour ?? ROUTING_SLIP_WRITES_PER_HOUR;
	const spent: number[] = [];
	const prune = (nowMs: number) => {
		while (spent.length > 0 && nowMs - (spent[0] ?? nowMs) >= 3_600_000)
			spent.shift();
	};
	return {
		allows(nowMs: number): boolean {
			prune(nowMs);
			const lastMinute = spent.filter((at) => nowMs - at < 60_000).length;
			return lastMinute < perMinute && spent.length < perHour;
		},
		spend(nowMs: number): void {
			spent.push(nowMs);
		},
	};
}

export type RoutingSlipWriteResult =
	| Readonly<{ ok: true; commitSha: string; treeSha: string }>
	| Readonly<{
			ok: false;
			status: number;
			step: string;
			retryAfterMs: number | undefined;
			rateLimited: boolean;
	  }>;

function refusalOf(response: Response, step: string): RoutingSlipWriteResult {
	const retryAfter = response.headers.get("retry-after")?.trim() ?? "";
	const retryAfterMs = /^\d+$/u.test(retryAfter)
		? Number(retryAfter) * 1_000
		: undefined;
	const rateLimited =
		response.status === 429 ||
		retryAfterMs !== undefined ||
		response.headers.get("x-ratelimit-remaining")?.trim() === "0";
	return {
		ok: false,
		status: response.status,
		step,
		retryAfterMs,
		rateLimited,
	};
}

const CreatedObject = z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/u) });

async function shaOf(response: Response): Promise<string | undefined> {
	try {
		const parsed = CreatedObject.safeParse(await response.json());
		return parsed.success ? parsed.data.sha : undefined;
	} catch {
		return undefined;
	}
}

type GitDataBody =
	| Readonly<{
			tree: readonly Readonly<{
				path: string;
				mode: "100644";
				type: "blob";
				content: string;
			}>[];
	  }>
	| Readonly<{ message: string; tree: string; parents: readonly string[] }>
	| Readonly<{ sha: string; force: true }>
	| Readonly<{ ref: string; sha: string }>;

const RunnerList = z.object({
	runners: z.array(
		z.object({
			name: z.string(),
			status: z.string(),
			busy: z.boolean(),
			labels: z.array(z.object({ name: z.string() })),
		}),
	),
});

export async function readRepositoryRunners(
	github: GithubTransport,
	target: Readonly<{ installationId: number; repository: string }>,
	nowMs: number,
): Promise<RepositoryRunnersView | undefined> {
	try {
		const response = await github.request(
			target.installationId,
			`/repos/${target.repository}/actions/runners?per_page=100`,
		);
		if (!response.ok) return undefined;
		const parsed = RunnerList.safeParse(await response.json());
		if (!parsed.success) return undefined;
		return {
			readAtMs: nowMs,
			runners: parsed.data.runners.map((runner) => ({
				name: runner.name,
				online: runner.status === "online",
				busy: runner.busy,
				labels: runner.labels.map((label) => label.name),
			})),
		};
	} catch {
		return undefined;
	}
}

export async function writeRoutingSlipCommit(
	github: GithubTransport,
	target: Readonly<{
		installationId: number;
		repository: string;
		message: string;
		treeSha?: string | undefined;
		signal?: AbortSignal | undefined;
		requestTimeoutMs?: number | undefined;
	}>,
): Promise<RoutingSlipWriteResult> {
	const git = `/repos/${target.repository}/git`;
	const requestTimeoutMs =
		target.requestTimeoutMs ?? ROUTING_SLIP_REQUEST_TIMEOUT_MS;
	const send = async (
		path: string,
		method: "POST" | "PATCH",
		body: GitDataBody,
	): Promise<Response> => {
		const timeout = AbortSignal.timeout(requestTimeoutMs);
		const signal = target.signal
			? AbortSignal.any([target.signal, timeout])
			: timeout;
		if (signal.aborted) return new Response(null, { status: 598 });
		const timedOut = new Promise<Response>((resolve) =>
			signal.addEventListener(
				"abort",
				() => resolve(new Response(null, { status: 598 })),
				{ once: true },
			),
		);
		try {
			return await Promise.race([
				github.request(
					target.installationId,
					path,
					method,
					JSON.stringify(body),
					undefined,
					signal,
				),
				timedOut,
			]);
		} catch {
			return new Response(null, { status: signal.aborted ? 598 : 599 });
		}
	};
	let treeSha = target.treeSha;
	if (!treeSha) {
		const tree = await send(`${git}/trees`, "POST", {
			tree: [
				{
					path: ROUTING_SLIP_TREE_PATH,
					mode: "100644",
					type: "blob",
					content: ROUTING_SLIP_TREE_CONTENT,
				},
			],
		});
		treeSha = tree.status === 201 ? await shaOf(tree) : undefined;
		if (!treeSha) return refusalOf(tree, "tree");
	}
	const commit = await send(`${git}/commits`, "POST", {
		message: target.message,
		tree: treeSha,
		parents: [],
	});
	const commitSha = commit.status === 201 ? await shaOf(commit) : undefined;
	if (!commitSha) return refusalOf(commit, "commit");
	const short = ROUTING_SLIP_REF.replace(/^refs\//u, "");
	const moved = await send(`${git}/refs/${short}`, "PATCH", {
		sha: commitSha,
		force: true,
	});
	if (moved.status === 200) return { ok: true, commitSha, treeSha };
	if (moved.status !== 422 && moved.status !== 404)
		return refusalOf(moved, "ref");
	const created = await send(`${git}/refs`, "POST", {
		ref: ROUTING_SLIP_REF,
		sha: commitSha,
	});
	if (created.status === 201) return { ok: true, commitSha, treeSha };
	return refusalOf(created, "ref");
}

export type RoutingSlipIssuerEvent =
	| "hobo_ci_slip_written"
	| "hobo_ci_slip_write_refused"
	| "hobo_ci_slip_write_failed"
	| "hobo_ci_slip_write_deferred"
	| "hobo_ci_slip_leader"
	| "hobo_ci_slip_decision_failed"
	| "hobo_ci_slip_tick_timeout";

export type RoutingSlipIssuerLog = (
	event: RoutingSlipIssuerEvent,
	fields: Readonly<Record<string, string | number | boolean>>,
) => void;

export type RoutingSlipTarget = Readonly<{
	repository: string;
	installationId: number;
}>;

export type RoutingSlipIssuerOptions = Readonly<{
	github: GithubTransport;
	labels: ReadonlySet<string>;
	relay: Readonly<{ nodeId: string; commit: string }>;
	leader: () => Promise<boolean>;
	targets: () => Promise<readonly RoutingSlipTarget[]>;
	decide: (repository: string) => Promise<RoutingSlipClasses>;
	now?: (() => number) | undefined;
	log?: RoutingSlipIssuerLog | undefined;
	heartbeatMs?: number | undefined;
	perMinute?: number | undefined;
	perHour?: number | undefined;
	refusedBackoffMs?: number | undefined;
	enabled?: (() => boolean) | undefined;
	onFirstLead?: (() => Promise<void> | void) | undefined;
	passDeadlineMs?: number | undefined;
	requestTimeoutMs?: number | undefined;
}>;

export type RoutingSlipPassStep =
	| "leader"
	| "first-lead"
	| "targets"
	| "decide"
	| "write";

export type RoutingSlipIssuerState = Readonly<{
	leading: boolean | undefined;
	lastWriteAtMs: number | undefined;
	lastOutcome: string;
}>;

export function routingSlipIssuerStateFields(state: RoutingSlipIssuerState) {
	return {
		leading: state.leading === undefined ? "unknown" : String(state.leading),
		lastWriteAt:
			state.lastWriteAtMs === undefined
				? "never"
				: new Date(state.lastWriteAtMs).toISOString(),
		lastOutcome: state.lastOutcome,
	};
}

class StalePass extends Error {}

const classesKey = (classes: RoutingSlipClasses) =>
	ROUTING_SLIP_CLASSES.map((name) => {
		const route = classes[name];
		return `${name}=${route.runner}/${route.tier}/${route.reason}`;
	}).join(";");

export function createRoutingSlipIssuer(options: RoutingSlipIssuerOptions) {
	const now = options.now ?? Date.now;
	const log = options.log ?? (() => undefined);
	const heartbeatMs = options.heartbeatMs ?? ROUTING_SLIP_HEARTBEAT_MS;
	const backoffMs = options.refusedBackoffMs ?? ROUTING_SLIP_REFUSED_BACKOFF_MS;
	const budget = createRoutingSlipBudget({
		perMinute: options.perMinute,
		perHour: options.perHour,
	});
	const written = new Map<string, { key: string; atMs: number }>();
	const trees = new Map<string, string>();
	const deferredLogged = new Set<string>();
	const installationRefusedUntilMs = new Map<number, number>();
	const repositoryRefusedUntilMs = new Map<string, number>();
	const refusedUntilMs = (target: RoutingSlipTarget) =>
		Math.max(
			installationRefusedUntilMs.get(target.installationId) ?? 0,
			repositoryRefusedUntilMs.get(target.repository) ?? 0,
		);
	let leading: boolean | undefined;
	let firstLead = true;
	let inFlight: Promise<void> | undefined;
	let writes = 0;
	let generation = 0;
	let step: RoutingSlipPassStep = "leader";
	let lastWriteAtMs: number | undefined;
	let lastOutcome = "none";
	const passDeadlineMs =
		options.passDeadlineMs ?? ROUTING_SLIP_PASS_DEADLINE_MS;

	const refusedBackoffEnd = (
		nowMs: number,
		slips: readonly Readonly<{ atMs: number }>[],
	) =>
		Math.min(
			nowMs + backoffMs,
			...slips
				.map((slip) => slip.atMs + ROUTING_SLIP_LIFETIME_MS - passDeadlineMs)
				.filter((retryAtMs) => retryAtMs > nowMs),
		);

	async function within<T>(
		pass: number,
		next: RoutingSlipPassStep,
		work: () => Promise<T> | T,
	): Promise<T> {
		if (pass !== generation) throw new StalePass();
		step = next;
		const value = await work();
		if (pass !== generation) throw new StalePass();
		return value;
	}

	async function issue(
		pass: number,
		signal: AbortSignal,
		target: RoutingSlipTarget,
		nowMs: number,
	) {
		let classes: RoutingSlipClasses;
		try {
			classes = await within(pass, "decide", () =>
				options.decide(target.repository),
			);
		} catch (error) {
			if (error instanceof StalePass) throw error;
			log("hobo_ci_slip_decision_failed", {
				repository: target.repository,
				message: error instanceof Error ? error.message : "unknown",
			});
			return;
		}
		const key = classesKey(classes);
		const last = written.get(target.repository);
		const changed = last?.key !== key;
		if (!changed && last && nowMs - last.atMs < heartbeatMs) return;
		if (!budget.allows(nowMs)) {
			if (!deferredLogged.has(target.repository)) {
				deferredLogged.add(target.repository);
				log("hobo_ci_slip_write_deferred", {
					repository: target.repository,
					reason: "budget",
				});
			}
			return;
		}
		deferredLogged.delete(target.repository);
		const message = routingSlipJson(
			{
				repository: target.repository,
				issuedAtMs: nowMs,
				classes,
				relay: options.relay,
			},
			options.labels,
		);
		budget.spend(nowMs);
		writes += 1;
		const result = await within(pass, "write", () =>
			writeRoutingSlipCommit(options.github, {
				signal,
				installationId: target.installationId,
				repository: target.repository,
				message,
				treeSha: trees.get(target.repository),
				requestTimeoutMs: options.requestTimeoutMs,
			}),
		);
		lastOutcome = result.ok ? "written" : `${result.step}:${result.status}`;
		if (result.ok) {
			lastWriteAtMs = nowMs;
			trees.set(target.repository, result.treeSha);
			written.set(target.repository, { key, atMs: nowMs });
			if (changed)
				log("hobo_ci_slip_written", {
					repository: target.repository,
					commit: result.commitSha,
					relayCommit: options.relay.commit,
					classes: key,
				});
			return;
		}
		if (result.status === 403 || result.status === 429) {
			const installationWide = result.rateLimited;
			const ownSlip = written.get(target.repository);
			const retryAtMs = Math.max(
				refusedBackoffEnd(
					nowMs,
					installationWide ? [...written.values()] : ownSlip ? [ownSlip] : [],
				),
				nowMs + (result.retryAfterMs ?? 0),
			);
			if (installationWide)
				installationRefusedUntilMs.set(target.installationId, retryAtMs);
			else repositoryRefusedUntilMs.set(target.repository, retryAtMs);
			log("hobo_ci_slip_write_refused", {
				repository: target.repository,
				status: result.status,
				step: result.step,
				scope: installationWide ? "installation" : "repository",
				retryAt: new Date(retryAtMs).toISOString(),
			});
			return;
		}
		log("hobo_ci_slip_write_failed", {
			repository: target.repository,
			status: result.status,
			step: result.step,
		});
	}

	async function tickOnce(pass: number, signal: AbortSignal): Promise<void> {
		if (options.enabled && !options.enabled()) return;
		let leads: boolean;
		try {
			leads = await within(pass, "leader", () => options.leader());
		} catch (error) {
			if (error instanceof StalePass) throw error;
			leads = false;
		}
		if (leads !== leading) {
			leading = leads;
			log("hobo_ci_slip_leader", {
				leader: leads,
				nodeId: options.relay.nodeId,
			});
		}
		if (!leads) return;
		if (firstLead) {
			firstLead = false;
			try {
				await within(pass, "first-lead", () => options.onFirstLead?.());
			} catch (error) {
				if (error instanceof StalePass) throw error;
			}
		}
		const targets = await within(pass, "targets", () => options.targets());
		for (const target of targets) {
			if (now() < refusedUntilMs(target)) continue;
			await issue(pass, signal, target, now());
		}
	}

	function tick(): Promise<void> {
		if (inFlight) return inFlight;
		generation += 1;
		const pass = generation;
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<void>((resolve) => {
			timer = setTimeout(() => {
				if (pass !== generation) return resolve();
				generation += 1;
				controller.abort();
				lastOutcome = `timeout:${step}`;
				log("hobo_ci_slip_tick_timeout", {
					step,
					deadlineMs: passDeadlineMs,
					nodeId: options.relay.nodeId,
				});
				resolve();
			}, passDeadlineMs);
			timer.unref?.();
		});
		const current = Promise.race([
			tickOnce(pass, controller.signal).catch(() => undefined),
			deadline,
		]).finally(() => {
			clearTimeout(timer);
			if (inFlight === current) inFlight = undefined;
		});
		inFlight = current;
		return current;
	}

	return {
		tick,
		state: (): RoutingSlipIssuerState => ({
			leading,
			lastWriteAtMs,
			lastOutcome,
		}),
		writes: () => writes,
	};
}

export type RoutingSlipIssuer = ReturnType<typeof createRoutingSlipIssuer>;
