import { EventEmitter, once } from "node:events";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { defineStation } from "@hobo/stations/yard";
import { AlchemyContext } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import { beforeAll, expect, it, vi } from "vitest";
import {
	type CheckoutDeployment,
	type CheckoutReceipt,
	routeCheckout,
	withCheckoutGateway,
} from "../budget-route.js";
import { checkoutApplication } from "../checkout/application.js";
import {
	CheckoutCleanupError,
	checkoutStack,
	withCheckoutDeployments,
} from "../checkout-deployment.js";
import { replayCheckoutTrace } from "../checkout-replay.js";
import { TeamService, teamCheckout, teamYard } from "./fixtures/team-yard.js";

beforeAll(async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-checkout-auth-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = directory;
	return async () => {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		await rm(directory, { recursive: true, force: true });
	};
});

function controlledEndpoint(
	name: string,
	monthlyEstimate = 3,
	initialCredit = 0,
) {
	const yard = configureYard({
		name,
		properties: { monthlyEstimate, initialCredit },
		mappings: teamCheckout.mappings,
		providers: teamCheckout.providers,
	});
	const requests: string[] = [];
	const host = {
		available: true,
		disconnected: false,
		getStatus: 200,
		requests,
		deployment: {
			yard,
			endpoint: new URL(`https://example.test/${yard.name}/checkout`),
			resourceType: TeamService.Type,
			async request(_endpoint, method): Promise<Response> {
				requests.push(method);
				if (host.disconnected) throw new Error("Connection closed");
				const status = method === "HEAD" ? 200 : host.getStatus;
				return new Response(method === "HEAD" ? null : yard.name, {
					status: host.available ? status : 503,
				});
			},
		} satisfies CheckoutDeployment,
	};
	return host;
}

it.each([
	{ awsStatus: 200, firstHost: "AWS", cloudflareRequests: ["HEAD", "GET"] },
	{
		awsStatus: 503,
		firstHost: "Cloudflare",
		cloudflareRequests: ["HEAD", "GET", "GET"],
	},
])(
	"serves the first GET from $firstHost after AWS returns $awsStatus, then expires credits and refuses over budget",
	async ({ awsStatus, firstHost, cloudflareRequests }) => {
		const aws = controlledEndpoint("AWS", 8, 8);
		aws.getStatus = awsStatus;
		const cloudflare = controlledEndpoint("Cloudflare");
		const lines: string[] = [];
		const receipts: CheckoutReceipt[] = [];
		await routeCheckout(
			[aws.deployment, cloudflare.deployment],
			(line) => lines.push(line),
			(receipt) => receipts.push(receipt),
		);
		expect(receipts).toMatchObject([
			{
				execution: "local",
				pricing: "demo-monthly-usd",
				capMicros: 5_000_000,
				reason: "credits-preferred",
				offers: [
					{ host: "AWS", healthy: true, creditMicros: 8_000_000, netMicros: 0 },
					{ host: "Cloudflare", healthy: true, netMicros: 3_000_000 },
				],
				attempts:
					awsStatus === 200
						? [{ host: "AWS", status: 200 }]
						: [
								{ host: "AWS", status: 503 },
								{ host: "Cloudflare", status: 200 },
							],
				result: { host: firstHost, status: 200 },
			},
			{
				reason: "lowest-cost-within-budget",
				offers: [
					{ host: "AWS", creditMicros: 0, netMicros: 8_000_000 },
					{ host: "Cloudflare" },
				],
				attempts: [{ host: "Cloudflare", status: 200 }],
				result: { host: "Cloudflare", status: 200 },
			},
			{
				reason: "budget-exhausted",
				capMicros: 2_000_000,
				attempts: [],
				result: { host: null, status: 503 },
			},
		]);
		expect(lines.filter((line) => line.includes("GET /checkout"))).toEqual([
			`  GET /checkout -> 200 ${firstHost}`,
			"  GET /checkout -> 200 Cloudflare",
			"  GET /checkout -> 503 budget-exhausted",
		]);
		const trace = receipts.map((receipt) => JSON.stringify(receipt)).join("\n");
		const replay = replayCheckoutTrace(trace);
		expect(replay.billedMicros).toBeNull();
		expect(replay.timeline.map(({ result }) => result.status)).toEqual([
			200, 200, 503,
		]);
		expect(replay.timeline[0]?.attempts).toHaveLength(
			awsStatus === 200 ? 1 : 2,
		);
		const altered = trace.replace('"netMicros":0', '"netMicros":1');
		expect(() => replayCheckoutTrace(altered)).toThrow("line 1");
		expect(aws.requests).toEqual(["HEAD", "GET"]);
		expect(cloudflare.requests).toEqual(cloudflareRequests);
	},
);

it("refreshes health at five seconds and keeps a healthy incumbent for savings under a dollar", async () => {
	const receipts: CheckoutReceipt[] = [];
	const first = controlledEndpoint("First", 2.5);
	const other = controlledEndpoint("Team edge");
	const lines: string[] = [];
	using clock = vi.spyOn(performance, "now").mockReturnValue(0);
	await withCheckoutGateway(
		[first.deployment, other.deployment],
		(line) => lines.push(line),
		async (url, setBudget) => {
			setBudget({ cap: 5, useCredits: false });
			expect((await fetch(url, { method: "POST" })).status).toBe(405);
			expect(first.requests).toEqual([]);
			expect(await (await fetch(url)).text()).toBe("First");
			first.available = false;
			clock.mockReturnValue(5_000);
			expect(await (await fetch(url)).text()).toBe("Team edge");
			first.available = true;
			for (const time of [10_000, 15_000]) {
				clock.mockReturnValue(time);
				expect(await (await fetch(url)).text()).toBe("Team edge");
			}
			other.available = false;
			first.available = false;
			clock.mockReturnValue(20_000);
			const refused = await fetch(url);
			expect(refused.status).toBe(503);
			expect(await refused.text()).toBe("no-healthy-offers");
		},
		(receipt) => receipts.push(receipt),
	);
	expect(receipts).toHaveLength(5);
	expect(receipts[1]).toMatchObject({
		offers: [
			{ host: "host-1", healthy: false },
			{ host: "host-2", healthy: true },
		],
		result: { host: "host-2", status: 200 },
	});
	expect(receipts[2]).toMatchObject({
		reason: "incumbent-held-hysteresis",
		heldIncumbent: "host-2",
		minSavingsToSwitchMicros: 1_000_000,
		attempts: [{ host: "host-2", status: 200 }],
	});
	expect(receipts[4]).toMatchObject({
		reason: "no-healthy-offers",
		attempts: [],
		result: { host: null, status: 503 },
	});
	expect(JSON.stringify(receipts)).not.toMatch(
		/example\.test|First|Team edge|https?:/u,
	);
	expect(
		lines.filter((line) => line.includes("incumbent-held-hysteresis")),
	).toHaveLength(2);
	expect(first.requests.filter((method) => method === "GET")).toHaveLength(1);
	expect(other.requests.filter((method) => method === "GET")).toHaveLength(3);
});

it("retries a failed GET at most once and excludes both failed hosts until the next probe", async () => {
	const receipts: CheckoutReceipt[] = [];
	const first = controlledEndpoint("First", 1);
	const other = controlledEndpoint("Second", 2);
	const last = controlledEndpoint("Last", 3);
	const lines: string[] = [];
	using clock = vi.spyOn(performance, "now").mockReturnValue(0);
	await withCheckoutGateway(
		[first.deployment, other.deployment, last.deployment],
		(line) => lines.push(line),
		async (url, setBudget) => {
			setBudget({ cap: 5, useCredits: false });
			first.getStatus = 403;
			expect((await fetch(url)).status).toBe(403);
			expect(other.requests).toEqual(["HEAD"]);
			first.disconnected = true;
			other.available = false;
			expect((await fetch(url)).status).toBe(503);
			expect(last.requests).toEqual(["HEAD"]);
			clock.mockReturnValue(4_999);
			expect(await (await fetch(url)).text()).toBe("Last");
			first.disconnected = false;
			first.getStatus = 200;
			clock.mockReturnValue(5_000);
			expect(await (await fetch(url)).text()).toBe("First");
		},
		(receipt) => receipts.push(receipt),
	);
	expect(receipts).toHaveLength(4);
	expect(receipts[1]).toMatchObject({
		selected: "host-1",
		attempts: [
			{ host: "host-1", status: 502, source: "transport" },
			{ host: "host-2", status: 503, source: "response" },
		],
		result: { host: "host-2", status: 503 },
	});
	expect(JSON.stringify(receipts)).not.toContain("Connection closed");
	expect(lines.filter((line) => line.includes("Retry"))).toHaveLength(1);
	expect(first.requests).toEqual(["HEAD", "GET", "GET", "HEAD", "GET"]);
	expect(other.requests).toEqual(["HEAD", "GET", "HEAD"]);
	expect(last.requests).toEqual(["HEAD", "GET", "HEAD"]);
});

it("ignores a late probe after a failed GET and never retries over budget", async () => {
	const first = controlledEndpoint("First", 2);
	const costly = controlledEndpoint("Costly", 6);
	const events = new EventEmitter();
	const { request } = first.deployment;
	using clock = vi.spyOn(performance, "now").mockReturnValue(0);
	first.getStatus = 503;
	first.deployment.request = async (url, method) => {
		const reply = await request(url, method);
		if (method === "GET" && first.requests.length === 2) {
			events.emit("reading");
			await once(events, "fail");
		} else if (method === "HEAD" && first.requests.length > 1) {
			events.emit("probing");
			await once(events, "resume");
		}
		return reply;
	};
	await withCheckoutGateway(
		[first.deployment, costly.deployment],
		vi.fn(),
		async (url, setBudget) => {
			setBudget({ cap: 5, useCredits: false });
			const read = fetch(url);
			await once(events, "reading");
			clock.mockReturnValue(5_000);
			const next = fetch(url);
			await once(events, "probing");
			events.emit("fail");
			const failure = await read;
			events.emit("resume");
			const refusal = await next;
			expect(failure.status).toBe(503);
			expect(await refusal.text()).toBe("budget-exhausted");
		},
	);
	expect(first.requests).toEqual(["HEAD", "GET", "HEAD"]);
	expect(costly.requests).toEqual(["HEAD", "HEAD"]);
});

it("deploys the checkout Bindle through a team Yard, stops forwarding over budget, and releases its endpoint", async () => {
	await import("../checkout/cloudflare-worker.js");
	const requests: string[] = [];
	const team = teamYard(checkoutApplication, (request) =>
		requests.push(`${request.method} ${new URL(request.url).pathname}`),
	);
	const station = defineStation("checkout", { yards: [team] });
	const endpoint = await withCheckoutDeployments(
		station.yards,
		async (deployments) => {
			const [deployment] = deployments;
			if (!deployment) throw new Error("Missing checkout deployment");
			expect(deployment.yard).toBe(team);
			expect(deployment.resourceType).toBe(TeamService.Type);
			const log: string[] = [];
			await routeCheckout(deployments, (line) => log.push(line));
			expect(requests).toEqual([
				"HEAD /checkout",
				"GET /checkout",
				"GET /checkout",
			]);
			expect(log.filter((line) => line.includes("Upstream"))).toEqual([
				`  Upstream ${deployment.endpoint.href}`,
				`  Upstream ${deployment.endpoint.href}`,
			]);
			expect(log.filter((line) => line.includes("GET /checkout"))).toEqual([
				`  GET /checkout -> 200 Hello from ${deployment.endpoint.host}!`,
				`  GET /checkout -> 200 Hello from ${deployment.endpoint.host}!`,
				"  GET /checkout -> 503 budget-exhausted",
			]);
			return deployment.endpoint;
		},
	);
	await expect(fetch(endpoint)).rejects.toThrow();
});

it("can retry destruction using the private state and stage from a failed teardown", async () => {
	let attempts = 0;
	const yard = configureYard({
		name: "Interrupted",
		mappings: teamCheckout.mappings,
		providers: () =>
			Provider.succeed(TeamService, {
				reconcile: () => Effect.succeed({ url: "http://127.0.0.1" }),
				delete: () =>
					++attempts === 1
						? Effect.die(new Error("local deletion interrupted"))
						: Effect.void,
			}),
	});
	const result = await withCheckoutDeployments(
		[yard],
		async () => undefined,
	).catch((error: Error) => error);
	if (!(result instanceof CheckoutCleanupError))
		throw new Error("Expected a cleanup error with recovery state");
	try {
		expect(result.stage).toMatch(/^demo-/u);
		expect(result.message).toContain(result.stateDirectory);
		expect(result.message).toContain(result.stage);
		expect(await readdir(result.stateDirectory)).toContain("state");
		expect((await stat(result.stateDirectory)).mode & 0o077).toBe(0);
		const ledger = join(result.stateDirectory, "checkout-teardown.json");
		expect((await stat(ledger)).mode & 0o077).toBe(0);
		expect(JSON.parse(await readFile(ledger, "utf8"))).toMatchObject({
			schema: "hobo.checkout-teardown/v1",
			execution: "local-emulator",
			stage: result.stage,
			billedMicros: null,
			targets: [{ yard: "Interrupted", state: "teardown-pending" }],
		});
		const retry = () =>
			Effect.runPromise(
				Effect.gen(function* () {
					const removal = yield* Alchemist.plan({
						stack: checkoutStack(yard),
						operation: "destroy",
						stage: result.stage,
						dev: true,
					});
					yield* Alchemist.apply(removal);
				}).pipe(
					Effect.scoped,
					Effect.provideService(AlchemyContext, {
						dotAlchemy: result.stateDirectory,
						dev: true,
						adopt: false,
						updateStateStore: false,
					}),
					Effect.provide(Alchemist.layer()),
				),
			);
		await retry();
		await retry();
		expect(attempts).toBe(2);
	} finally {
		await rm(result.stateDirectory, { recursive: true, force: true });
	}
});
