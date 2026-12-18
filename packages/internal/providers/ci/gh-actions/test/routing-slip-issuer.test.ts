import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	createGithubAppTransport,
	type GithubTransport,
} from "../src/github.js";
import { withGithubReadCache } from "../src/github-read-cache.js";
import { readBoxRoutingPolicy } from "../src/isolated-worker/box-routing-policy.js";
import {
	createRoutingSlipBudget,
	createRoutingSlipIssuer,
	createRoutingStallWatch,
	decideRoutingSlipClasses,
	ROUTING_SLIP_PASS_DEADLINE_MS,
	type RoutingSlipClasses,
	type RoutingSlipDecisionInput,
	writeRoutingSlipCommit,
} from "../src/isolated-worker/routing-slip-issuer.js";
import { createRelayTrace, traceGithubTransport } from "../src/relay-trace.js";
import {
	judgeRoutingSlip,
	ROUTING_SLIP_LIFETIME_MS,
} from "../src/routing-slip.js";
import { runnerRoutingLabels } from "../src/runner-routing.js";

const REPOSITORY = "Hobo-Labs/HoBo";
const root = fileURLToPath(new URL("../../../../../..", import.meta.url));
const POLICY = readBoxRoutingPolicy(root).policy;
const LABELS = runnerRoutingLabels(POLICY);
const NOW = Date.parse("2026-11-13T16:00:00.000Z");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const none: ReadonlySet<string> = new Set();
type Json = z.infer<ReturnType<typeof z.json>>;
const CommitBody = z.object({ message: z.string() });
const messageOf = (call: { body: Json } | undefined) =>
	CommitBody.parse(call?.body).message;
const both = new Set(["hobo", "hobo-trunk"]);

function decide(overrides: Partial<RoutingSlipDecisionInput> = {}) {
	return decideRoutingSlipClasses({
		policy: POLICY,
		served: both,
		refused: none,
		stalled: none,
		full: none,
		...overrides,
	});
}

function gitApi(
	options: { refExists?: boolean; status?: (method: string) => number } = {},
) {
	let refExists = options.refExists ?? false;
	let sequence = 0;
	const calls: { method: string; path: string; body: Json; atMs: number }[] =
		[];
	const clock = { now: NOW };
	const sha = () => (++sequence).toString(16).padStart(40, "0");
	const transport: GithubTransport = {
		async request(_installationId, path, method = "GET", body) {
			calls.push({
				method,
				path,
				body: body === undefined ? null : z.json().parse(JSON.parse(body)),
				atMs: clock.now,
			});
			const forced = options.status?.(method);
			if (forced !== undefined && forced >= 400)
				return new Response(null, { status: forced });
			if (method === "POST" && path.endsWith("/git/trees"))
				return Response.json({ sha: sha() }, { status: 201 });
			if (method === "POST" && path.endsWith("/git/commits"))
				return Response.json({ sha: sha() }, { status: 201 });
			if (method === "PATCH")
				return refExists
					? Response.json({}, { status: 200 })
					: new Response(null, { status: 422 });
			if (method === "POST" && path.endsWith("/git/refs")) {
				refExists = true;
				return Response.json({}, { status: 201 });
			}
			return new Response(null, { status: 404 });
		},
	};
	const commits = () =>
		calls.filter(
			(call) => call.method === "POST" && call.path.endsWith("/git/commits"),
		);
	return { transport, calls, clock, commits };
}

describe("the routing slip decision (ADR-0181, decision 5)", () => {
	it("sends every class to its fleet label while the fleet is open", () => {
		expect(decide()).toEqual({
			pr: { runner: "hobo", tier: "fleet", reason: "fleet-open" },
			fork: { runner: "hobo", tier: "fleet", reason: "fleet-open" },
			trunk: { runner: "hobo-trunk", tier: "fleet", reason: "fleet-open" },
		});
	});

	it("a box busy with its own jobs is fleet-busy, never refused", () => {
		const classes = decide({ full: both });
		expect(classes.pr).toEqual({
			runner: "hobo",
			tier: "fleet",
			reason: "fleet-busy",
		});
		expect(classes.trunk.reason).toBe("fleet-busy");
	});

	it("refuses a label no live node serves, one that stalled and one with no capacity", () => {
		expect(decide({ served: new Set(["hobo"]) }).trunk).toEqual({
			runner: "",
			tier: "refused",
			reason: "no-node",
		});
		expect(decide({ stalled: new Set(["hobo-trunk"]) }).trunk.reason).toBe(
			"stalled",
		);
		expect(decide({ refused: new Set(["hobo"]) }).pr).toEqual({
			runner: "",
			tier: "refused",
			reason: "no-capacity",
		});
	});

	it("refuses each class independently and publishes no alternate runner", () => {
		const classes = decide({ refused: new Set(["hobo"]) });
		expect(classes.pr).toEqual({
			runner: "",
			tier: "refused",
			reason: "no-capacity",
		});
		expect(classes.fork).toEqual(classes.pr);
		expect(classes.trunk.runner).toBe("hobo-trunk");
	});

	it("a fork never asks for the trunk label", () => {
		for (const classes of [
			decide(),
			decide({ full: both }),
			decideRoutingSlipClasses({
				policy: { ...POLICY, pin: "fleet" },
				served: both,
				refused: none,
				stalled: none,
				full: none,
			}),
		])
			expect(classes.fork.runner).not.toBe("hobo-trunk");
	});

	it("writes a committed pin into every class", () => {
		const pinned = (pin: "fleet" | "local" | "github") =>
			decideRoutingSlipClasses({
				policy: { ...POLICY, pin },
				served: none,
				refused: both,
				stalled: none,
				full: none,
			});
		expect(pinned("github").pr).toEqual({
			runner: "ubuntu-24.04",
			tier: "github",
			reason: "pinned",
		});
		expect(pinned("fleet").trunk).toEqual({
			runner: "hobo-trunk",
			tier: "fleet",
			reason: "pinned",
		});
		expect(pinned("local").pr.runner).toBe("hobo-local-host");
		expect(pinned("local").fork).toEqual({
			runner: "",
			tier: "refused",
			reason: "local-pin-on-fork",
		});
	});
});

describe("the stall watch", () => {
	const lease = (
		id: string,
		state: "waiting" | "started",
		assignedAtMs: number,
	) => ({
		id,
		label: "hobo",
		waiting: state === "waiting",
		started: state === "started",
		assignedAtMs,
	});

	it("names a label with work assigned and nothing started for the limit", () => {
		const watch = createRoutingStallWatch({
			stallMs: 600_000,
			startedAtMs: NOW,
		});
		const waiting = [lease("a", "waiting", NOW)];
		expect(watch.observe(NOW + 599_999, waiting)).toEqual(new Set());
		expect(watch.observe(NOW + 600_000, waiting)).toEqual(new Set(["hobo"]));
	});

	it("a job that started lately keeps the label from stalling", () => {
		const watch = createRoutingStallWatch({
			stallMs: 600_000,
			startedAtMs: NOW,
		});
		watch.observe(NOW + 500_000, [lease("b", "started", NOW)]);
		const leases = [lease("a", "waiting", NOW), lease("b", "started", NOW)];
		expect(watch.observe(NOW + 700_000, leases)).toEqual(new Set());
		expect(watch.observe(NOW + 1_100_000, leases)).toEqual(new Set(["hobo"]));
	});

	it("a restart is never a stall: the clock starts with the watch", () => {
		const watch = createRoutingStallWatch({
			stallMs: 600_000,
			startedAtMs: NOW,
		});
		expect(
			watch.observe(NOW + 1_000, [lease("a", "waiting", NOW - 3_600_000)]),
		).toEqual(new Set());
	});
});

describe("writing the slip", () => {
	it("returns a timeout result without sending a cancelled write", async () => {
		const api = gitApi();
		await expect(
			writeRoutingSlipCommit(api.transport, {
				installationId: 7,
				repository: REPOSITORY,
				message: "{}",
				signal: AbortSignal.abort(),
			}),
		).resolves.toMatchObject({ ok: false, status: 598, step: "tree" });
		expect(api.calls).toEqual([]);
	});
	it("makes the tree once, a parentless commit, then creates or moves the ref", async () => {
		const api = gitApi();
		const first = await writeRoutingSlipCommit(api.transport, {
			installationId: 7,
			repository: REPOSITORY,
			message: "{}",
		});
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		const second = await writeRoutingSlipCommit(api.transport, {
			installationId: 7,
			repository: REPOSITORY,
			message: "{}",
			treeSha: first.treeSha,
		});
		expect(second.ok).toBe(true);
		expect(api.calls.map((call) => `${call.method} ${call.path}`)).toEqual([
			`POST /repos/${REPOSITORY}/git/trees`,
			`POST /repos/${REPOSITORY}/git/commits`,
			`PATCH /repos/${REPOSITORY}/git/refs/hobo/routing-slip`,
			`POST /repos/${REPOSITORY}/git/refs`,
			`POST /repos/${REPOSITORY}/git/commits`,
			`PATCH /repos/${REPOSITORY}/git/refs/hobo/routing-slip`,
		]);
		expect(api.calls[1]?.body).toEqual({
			message: "{}",
			tree: first.treeSha,
			parents: [],
		});
		expect(api.calls[2]?.body).toMatchObject({ force: true });
		expect(api.calls[3]?.body).toMatchObject({ ref: "refs/hobo/routing-slip" });
	});

	it("reports the status and step of a refusal", async () => {
		const api = gitApi({ status: (method) => (method === "POST" ? 403 : 0) });
		expect(
			await writeRoutingSlipCommit(api.transport, {
				installationId: 7,
				repository: REPOSITORY,
				message: "{}",
			}),
		).toEqual({
			ok: false,
			status: 403,
			step: "tree",
			retryAfterMs: undefined,
			rateLimited: false,
		});
	});
});

describe("the issuer (ADR-0181, decisions 1-2)", () => {
	const histories = [false, true].flatMap((restart) =>
		[60_000, ROUTING_SLIP_LIFETIME_MS].flatMap((delay) =>
			[false, true].map((limited) => ({ restart, delay, limited })),
		),
	);
	it.each(histories)(
		"models publication and expiry with restart=$restart delay=$delay limited=$limited",
		async ({ restart, delay, limited }) => {
			let leader = true;
			let throttle = false;
			let busy = false;
			const api = gitApi({
				refExists: true,
				status: () => (throttle ? 429 : 200),
			});
			const boot = () =>
				issuer(api, {
					leader: async () => leader,
					decide: async () => decide({ full: busy ? both : none }),
				});
			let relay = boot();
			let published = NOW;
			let message = "";
			const step = async (writes: boolean) => {
				const publications = () =>
					api.calls.filter((call) => call.method === "PATCH").length;
				const before = publications();
				await relay.tick();
				expect(publications() - before).toBe(Number(writes));
				if (writes) {
					published = api.clock.now;
					message = messageOf(api.commits().at(-1));
				}
				const read = judgeRoutingSlip(message, {
					repository: REPOSITORY,
					labels: LABELS,
					nowMs: api.clock.now,
				});
				expect(read.ok).toBe(
					api.clock.now - published < ROUTING_SLIP_LIFETIME_MS,
				);
				if (read.ok) {
					expect(read.slip.classes.fork.runner).toBe(POLICY.labels.fleet);
					expect(read.slip.classes.pr.reason).toBe(
						published === NOW ? "fleet-open" : "fleet-busy",
					);
				}
			};
			await step(true);
			busy = true;
			throttle = limited;
			api.clock.now += 10_000;
			await step(!limited);
			throttle = false;
			leader = false;
			if (restart) relay = boot();
			api.clock.now += delay;
			await step(false);
			leader = true;
			await step(restart || delay >= ROUTING_SLIP_LIFETIME_MS);
			api.clock.now += ROUTING_SLIP_LIFETIME_MS;
			await step(true);
		},
	);

	it("cancels a pending ref update during token acquisition without cancelling the shared token", async () => {
		const { privateKey } = generateKeyPairSync("rsa", {
			modulusLength: 2048,
			privateKeyEncoding: { type: "pkcs1", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		});
		const token = Promise.withResolvers<Response>();
		const methods: string[] = [];
		const transport = createGithubAppTransport({
			appId: "7",
			privateKey,
			fetch: async (_url, init) => {
				methods.push(init?.method ?? "GET");
				return token.promise;
			},
		});
		const trace = createRelayTrace({ sink: async () => {}, resource: {} });
		const github = traceGithubTransport(withGithubReadCache(transport), trace);
		try {
			const pass = new AbortController();
			const move = github.request(
				7,
				"/repos/Hobo-Labs/HoBo/git/refs/hobo/routing-slip",
				"PATCH",
				"{}",
				undefined,
				pass.signal,
			);
			const shared = transport.installationToken(7);
			pass.abort();
			token.resolve(Response.json({ token: "fixture" }));
			await expect(move).rejects.toMatchObject({ name: "AbortError" });
			await expect(shared).resolves.toBe("fixture");
			expect(methods).toEqual(["POST"]);
		} finally {
			await trace.close();
		}
	});
	it("an expired pass cannot publish over its successor after a delayed response", async () => {
		vi.useFakeTimers();
		try {
			for (const pauseAt of ["/trees", "/commits", "/refs/hobo/routing-slip"]) {
				const api = gitApi();
				const resume = Promise.withResolvers<void>();
				let paused = false;
				let pendingSignal: AbortSignal | undefined;
				const slips = issuer(api, {
					decide: async () => {
						if (!paused)
							await new Promise((resolve) =>
								setTimeout(resolve, ROUTING_SLIP_PASS_DEADLINE_MS - 1000),
							);
						return decide();
					},
					github: {
						async request(...args) {
							const response = await api.transport.request(...args);
							if (!paused && args[1].endsWith(pauseAt)) {
								paused = true;
								pendingSignal = args[5];
								if (args[2] === "PATCH") await resume.promise;
								else {
									const read = response.json.bind(response);
									response.json = async () => {
										await resume.promise;
										return read();
									};
								}
							}
							return response;
						},
					},
				});
				const first = slips.tick();
				await vi.advanceTimersByTimeAsync(ROUTING_SLIP_PASS_DEADLINE_MS);
				await first;
				expect(pendingSignal?.aborted).toBe(true);
				expect(slips.state().lastOutcome).toBe("timeout:write");
				api.clock.now += ROUTING_SLIP_PASS_DEADLINE_MS;
				await slips.tick();
				expect(slips.state().lastOutcome).toBe("written");
				const completed = api.calls.length;
				resume.resolve();
				await vi.advanceTimersByTimeAsync(0);
				expect(api.calls.slice(completed), pauseAt).toEqual([]);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	const flipping = () => {
		let calls = 0;
		return async (): Promise<RoutingSlipClasses> =>
			decide({ full: ++calls % 2 === 0 ? both : none });
	};
	const issuer = (
		api: ReturnType<typeof gitApi>,
		overrides: Partial<Parameters<typeof createRoutingSlipIssuer>[0]> = {},
	) =>
		createRoutingSlipIssuer({
			github: api.transport,
			labels: LABELS,
			relay: { nodeId: "box-a", commit: COMMIT },
			leader: async () => true,
			targets: async () => [{ repository: REPOSITORY, installationId: 7 }],
			decide: async () => decide(),
			now: () => api.clock.now,
			...overrides,
		});

	it("writes a slip the route job accepts, naming the relay and its commit", async () => {
		const api = gitApi();
		await issuer(api).tick();
		const message = messageOf(api.commits()[0]);
		const judged = judgeRoutingSlip(message, {
			repository: REPOSITORY,
			nowMs: NOW + 1_000,
			labels: LABELS,
		});
		expect(judged.ok).toBe(true);
		if (judged.ok)
			expect(judged.slip.relay).toEqual({ nodeId: "box-a", commit: COMMIT });
	});

	it("writes on a change and as a 3-minute heartbeat, not on every tick", async () => {
		const api = gitApi();
		const slips = issuer(api);
		for (let second = 0; second < 600; second += 10) {
			api.clock.now = NOW + second * 1_000;
			await slips.tick();
		}
		expect(api.commits().map((call) => (call.atMs - NOW) / 1_000)).toEqual([
			0, 180, 360, 540,
		]);
	});

	it("never writes more than 20 slips a minute or 300 an hour", async () => {
		const api = gitApi();
		const slips = issuer(api, { decide: flipping() });
		for (let second = 0; second < 2 * 3_600; second += 1) {
			api.clock.now = NOW + second * 1_000;
			await slips.tick();
		}
		const times = api.commits().map((call) => call.atMs);
		for (const at of times) {
			expect(
				times.filter((other) => other >= at && other < at + 60_000).length,
			).toBeLessThanOrEqual(20);
			expect(
				times.filter((other) => other >= at && other < at + 3_600_000).length,
			).toBeLessThanOrEqual(300);
		}
		expect(times.length).toBeGreaterThan(300);
		expect(times.length).toBeLessThanOrEqual(600);
	}, 30_000);

	it("a 100-run burst adds no writes: only a changed decision does", async () => {
		const api = gitApi();
		const slips = issuer(api);
		await Promise.all(Array.from({ length: 100 }, () => slips.tick()));
		for (let index = 0; index < 100; index += 1) {
			api.clock.now = NOW + index * 100;
			await slips.tick();
		}
		expect(api.commits()).toHaveLength(1);
	});

	it("only the slip leader writes", async () => {
		const api = gitApi();
		const nodes = ["box-a", "box-b", "box-c"];
		const leader = (id: string) => async () => [...nodes].sort()[0] === id;
		const fleet = nodes.map((id) =>
			issuer(api, {
				leader: leader(id),
				relay: { nodeId: id, commit: COMMIT },
				decide: flipping(),
			}),
		);
		for (let second = 0; second < 600; second += 10) {
			api.clock.now = NOW + second * 1_000;
			for (const slips of fleet) await slips.tick();
		}
		expect(fleet.map((slips) => slips.writes() > 0)).toEqual([
			true,
			false,
			false,
		]);
		for (const call of api.commits())
			expect(messageOf(call)).toContain('"nodeId":"box-a"');
	});

	it("backs off 10 minutes after a 403 or 429 and logs the refusal", async () => {
		for (const status of [403, 429]) {
			let refuse = true;
			const api = gitApi({
				status: (method) => (refuse && method === "POST" ? status : 0),
			});
			const events: { event: string; status?: unknown }[] = [];
			const slips = issuer(api, {
				decide: flipping(),
				log: (event, fields) => events.push({ event, status: fields.status }),
			});
			await slips.tick();
			refuse = false;
			for (let second = 10; second < 600; second += 10) {
				api.clock.now = NOW + second * 1_000;
				await slips.tick();
			}
			expect(api.commits()).toHaveLength(0);
			api.clock.now = NOW + 600_000;
			await slips.tick();
			expect(api.commits()).toHaveLength(1);
			expect(
				events.filter((entry) => entry.event === "hobo_ci_slip_write_refused"),
			).toEqual([{ event: "hobo_ci_slip_write_refused", status }]);
		}
	});

	const refusingApi = (refused: (repository: string) => boolean) => {
		const api = gitApi();
		const accepted = new Map<string, Json>();
		let refusedStatus = 403;
		let refusedHeaders: Record<string, string> = {};
		const transport: GithubTransport = {
			async request(installationId, path, method = "GET", body) {
				const repository = path.split("/").slice(2, 4).join("/");
				if (method === "POST" && refused(repository))
					return new Response(null, {
						status: refusedStatus,
						headers: refusedHeaders,
					});
				const response = await api.transport.request(
					installationId,
					path,
					method,
					body,
				);
				if (path.endsWith("/git/commits") && body !== undefined)
					accepted.set(repository, z.json().parse(JSON.parse(body)));
				return response;
			},
		};
		return {
			...api,
			transport,
			refuseWith: (status: number, headers: Record<string, string> = {}) => {
				refusedStatus = status;
				refusedHeaders = headers;
			},
			current: (repository: string) =>
				messageOf({ body: accepted.get(repository) ?? null }),
		};
	};
	const unexpired = (message: string, repository: string, nowMs: number) =>
		judgeRoutingSlip(message, {
			repository,
			nowMs: nowMs + 9_999,
			labels: LABELS,
		});

	it("a refused heartbeat retries before the current slip expires, so the route job always finds one", async () => {
		for (const status of [403, 429]) {
			let refuse = false;
			const api = refusingApi(() => refuse);
			api.refuseWith(status);
			const slips = issuer(api);
			await slips.tick();
			for (let second = 10; second <= 1_800; second += 10) {
				api.clock.now = NOW + second * 1_000;
				refuse = second === 180;
				await slips.tick();
				expect(
					unexpired(api.current(REPOSITORY), REPOSITORY, api.clock.now),
				).toMatchObject({ ok: true });
			}
		}
	});

	it("a refusal for one repository does not let another repository's slip expire", async () => {
		const OTHER = "Hobo-Labs/Other";
		let refuseFor: string | undefined;
		const api = refusingApi((repository) => repository === refuseFor);
		const slips = issuer(api, {
			targets: async () => [
				{ repository: REPOSITORY, installationId: 7 },
				{ repository: OTHER, installationId: 7 },
			],
		});
		await slips.tick();
		for (let second = 10; second <= 1_800; second += 10) {
			api.clock.now = NOW + second * 1_000;
			refuseFor = second === 180 ? REPOSITORY : undefined;
			await slips.tick();
			for (const repository of [REPOSITORY, OTHER])
				expect(
					unexpired(api.current(repository), repository, api.clock.now),
				).toMatchObject({ ok: true });
		}
	});

	it("a repository GitHub refuses on every write backs off alone; the others stay current", async () => {
		const OTHER = "Hobo-Labs/Other";
		const tried: number[] = [];
		const api = refusingApi((repository) => {
			if (repository !== REPOSITORY) return false;
			tried.push((api.clock.now - NOW) / 1_000);
			return true;
		});
		const slips = issuer(api, {
			targets: async () => [
				{ repository: REPOSITORY, installationId: 7 },
				{ repository: OTHER, installationId: 7 },
			],
		});
		for (let second = 0; second <= 1_800; second += 10) {
			api.clock.now = NOW + second * 1_000;
			await slips.tick();
			expect(unexpired(api.current(OTHER), OTHER, api.clock.now)).toMatchObject(
				{ ok: true },
			);
		}
		expect(tried).toEqual([0, 600, 1_200, 1_800]);
	});

	it("a rate-limited refusal backs off every repository of the installation", async () => {
		for (const headers of [
			{ "x-ratelimit-remaining": "0" },
			{ "retry-after": "60" },
		]) {
			const OTHER = "Hobo-Labs/Other";
			let refuse = true;
			const api = refusingApi(
				(repository) => refuse && repository === REPOSITORY,
			);
			api.refuseWith(403, headers);
			const slips = issuer(api, {
				targets: async () => [
					{ repository: REPOSITORY, installationId: 7 },
					{ repository: OTHER, installationId: 7 },
				],
			});
			await slips.tick();
			refuse = false;
			api.clock.now = NOW + 10_000;
			await slips.tick();
			expect(api.commits()).toHaveLength(0);
		}
	});

	it("never writes before GitHub's Retry-After, and logs when it will try again", async () => {
		for (const status of [403, 429]) {
			let refuse = true;
			const api = refusingApi(() => refuse);
			api.refuseWith(status, { "retry-after": "900" });
			const events: Readonly<Record<string, string | number | boolean>>[] = [];
			const slips = issuer(api, {
				decide: flipping(),
				log: (event, fields) => events.push({ event, ...fields }),
			});
			await slips.tick();
			refuse = false;
			for (let second = 10; second < 900; second += 10) {
				api.clock.now = NOW + second * 1_000;
				await slips.tick();
			}
			expect(api.commits()).toHaveLength(0);
			api.clock.now = NOW + 900_000;
			await slips.tick();
			expect(api.commits()).toHaveLength(1);
			expect(
				events.filter((entry) => entry.event === "hobo_ci_slip_write_refused"),
			).toEqual([
				{
					event: "hobo_ci_slip_write_refused",
					repository: REPOSITORY,
					status,
					step: "tree",
					scope: "installation",
					retryAt: new Date(NOW + 900_000).toISOString(),
				},
			]);
		}
	});

	it("logs the real retry time of a refusal, before the current slip expires", async () => {
		let refuse = false;
		const api = refusingApi(() => refuse);
		const events: Readonly<Record<string, string | number | boolean>>[] = [];
		const slips = issuer(api, {
			log: (event, fields) => events.push({ event, ...fields }),
		});
		await slips.tick();
		refuse = true;
		api.clock.now = NOW + 180_000;
		await slips.tick();
		expect(
			events.filter((entry) => entry.event === "hobo_ci_slip_write_refused"),
		).toEqual([
			{
				event: "hobo_ci_slip_write_refused",
				repository: REPOSITORY,
				status: 403,
				step: "commit",
				scope: "repository",
				retryAt: new Date(
					NOW + ROUTING_SLIP_LIFETIME_MS - ROUTING_SLIP_PASS_DEADLINE_MS,
				).toISOString(),
			},
		]);
	});

	it("runs the first-lead step once, and only on the leader", async () => {
		const api = gitApi();
		let leads = false;
		let ran = 0;
		const slips = issuer(api, {
			leader: async () => leads,
			onFirstLead: () => {
				ran += 1;
			},
		});
		await slips.tick();
		expect(ran).toBe(0);
		leads = true;
		await slips.tick();
		await slips.tick();
		expect(ran).toBe(1);
	});

	it("a pass stuck on the leader, the decision or a write times out and a later tick writes", async () => {
		const never = <T>() => new Promise<T>(() => undefined);
		const cases: {
			step: string;
			overrides: (api: ReturnType<typeof gitApi>) => {
				leader?: () => Promise<boolean>;
				decide?: () => Promise<RoutingSlipClasses>;
				github?: GithubTransport;
			};
		}[] = [
			{
				step: "leader",
				overrides: () => {
					let calls = 0;
					return {
						leader: () => (++calls === 1 ? never() : Promise.resolve(true)),
					};
				},
			},
			{
				step: "decide",
				overrides: () => {
					let calls = 0;
					return {
						decide: () => (++calls === 1 ? never() : Promise.resolve(decide())),
					};
				},
			},
			{
				step: "write",
				overrides: (api) => {
					let calls = 0;
					return {
						github: {
							request: (...args) =>
								++calls === 1 ? never() : api.transport.request(...args),
						},
					};
				},
			},
		];
		for (const { step, overrides } of cases) {
			const api = gitApi();
			const events: { event: string; step?: unknown }[] = [];
			const slips = issuer(api, {
				...overrides(api),
				passDeadlineMs: step === "write" ? 200 : 20,
				requestTimeoutMs: 10_000,
				log: (event, fields) => events.push({ event, step: fields.step }),
			});
			await slips.tick();
			expect(
				events.filter((entry) => entry.event === "hobo_ci_slip_tick_timeout"),
			).toEqual([{ event: "hobo_ci_slip_tick_timeout", step }]);
			expect(slips.state().lastOutcome).toBe(`timeout:${step}`);
			expect(api.commits()).toHaveLength(0);
			api.clock.now = NOW + 10_000;
			await slips.tick();
			expect(api.commits()).toHaveLength(1);
			expect(slips.state()).toEqual({
				leading: true,
				lastWriteAtMs: NOW + 10_000,
				lastOutcome: "written",
			});
		}
	});

	it("a GitHub request that never answers fails the write on its own timeout", async () => {
		const api = gitApi();
		const result = await writeRoutingSlipCommit(
			{ request: () => new Promise<Response>(() => undefined) },
			{
				installationId: 7,
				repository: REPOSITORY,
				message: "{}",
				requestTimeoutMs: 20,
			},
		);
		expect(result).toEqual({
			ok: false,
			status: 598,
			step: "tree",
			retryAfterMs: undefined,
			rateLimited: false,
		});
		expect(api.calls).toHaveLength(0);
	});

	it("writes nothing while disabled or with no leader to be found", async () => {
		const api = gitApi();
		await issuer(api, { enabled: () => false }).tick();
		await issuer(api, {
			leader: async () => {
				throw new Error("board unreachable");
			},
		}).tick();
		expect(api.calls).toHaveLength(0);
	});
});

describe("the budget", () => {
	it("allows 20 a minute and 300 an hour", () => {
		const budget = createRoutingSlipBudget();
		let spent = 0;
		for (let second = 0; second < 3_600; second += 1) {
			const at = NOW + second * 1_000;
			if (budget.allows(at)) {
				budget.spend(at);
				spent += 1;
			}
		}
		expect(spent).toBe(300);
	});
});

describe("the box's committed routing policy (ADR-0181, decision 4)", () => {
	it("refuses to start without a readable, valid committed policy", () => {
		const empty = mkdtempSync(join(tmpdir(), "hobo-routing-"));
		expect(() => readBoxRoutingPolicy(empty)).toThrow(
			/missing box routing policy/u,
		);
		const dir = mkdtempSync(join(tmpdir(), "hobo-routing-"));
		const hobo = join(dir, ".hobo");
		mkdirSync(hobo);
		writeFileSync(join(hobo, "ci.json"), JSON.stringify({}));
		expect(() => readBoxRoutingPolicy(dir)).toThrow(/missing runnerRouting/u);
		writeFileSync(
			join(hobo, "ci.json"),
			JSON.stringify({ runnerRouting: { pin: "sometimes" } }),
		);
		expect(() => readBoxRoutingPolicy(dir)).toThrow(/invalid runnerRouting/u);
	});
});
