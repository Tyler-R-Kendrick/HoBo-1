import { expect, it, vi } from "vitest";
import type { JsonObject } from "../../json-inspect.js";
import { checkout, describeBindle, materialize } from "./bindles.js";
import { artifact } from "./bundle.js";
import type { CloudSource } from "./cloud/contract.js";
import { workflow } from "./github/workflow.js";
import { liveSession } from "./session.js";
import type { Provider } from "./types.js";
import { apps, staticSite } from "./types.js";

it("the guide derives placements from its web, API and job Bindles", () => {
	for (const id of apps) {
		const declaration = describeBindle(id);
		expect(declaration.entry).toBe("web");
		expect(declaration.shared).toBe(!staticSite(id));
	}
	expect(describeBindle("gateway").entry).toBe("api");
	expect(describeBindle("sandbox").entry).toBe("api");
	expect(describeBindle("ci").entry).toBe("job");
	expect(materialize(checkout)).toBe(workflow);
});

const origin = "http://127.0.0.1:4321";
const post = (path: string, body: JsonObject = {}) =>
	new Request(origin + "/api/live/" + path, {
		method: "POST",
		body: JSON.stringify(body),
	});
const receipt = {
	claimUrl: "https://dash.cloudflare.com/claim-preview?claimToken=private",
	expiresAt: new Date(Date.now() + 3600_000).toISOString(),
	expirySource: "provider",
} as const;

it("separates both ownership links, deployment checks and the visitor session", async () => {
	const pages = new Map<string, string>();
	const upload = vi.fn(
		async ({ provider, source }: CloudSource & { provider: Provider }) => {
			const url =
				provider === "cloudflare"
					? "https://example.workers.dev/"
					: "https://example.netlify.app/";
			pages.set(url, source.replaceAll('\\\\"', '"').replaceAll('\\"', '"'));
			return {
				...receipt,
				url,
				claimUrl:
					provider === "cloudflare"
						? receipt.claimUrl
						: "https://app.netlify.com/drop/example#drop_token=private",
			};
		},
	);
	const visitor = liveSession(
		origin,
		upload,
		async (url) => new Response(pages.get(String(url))),
	);
	const other = liveSession(origin, upload);
	expect(
		(
			await visitor(
				post("deploy", { kind: "todo", provider: "netlify", consent: false }),
			)
		).ok,
	).toBe(false);
	expect(upload).not.toHaveBeenCalled();
	for (const provider of ["cloudflare", "netlify"]) {
		const response = await visitor(
			post("deploy", { kind: "todo", provider, consent: true }),
		);
		const { id, verified } = await response.json();
		expect(verified).toBe(false);
		expect(await (await visitor(post("verify", { id }))).json()).toMatchObject({
			verified: true,
		});
		expect((await other(post("claim", { id }))).ok).toBe(false);
		expect((await visitor(post("access", { id }))).ok).toBe(false);
		const claim = await (await visitor(post("claim", { id }))).json();
		expect(claim.url).toContain(
			provider === "cloudflare" ? "dash.cloudflare.com/" : "app.netlify.com/",
		);
	}
	const records = await (await visitor(post("list"))).text();
	expect(records).not.toContain("private");
	expect(pages.size).toBe(2);
	expect(upload).toHaveBeenCalledTimes(2);
});

it("retains ownership after an unconfirmed upload and never reports a successful site", async () => {
	const visitor = liveSession(origin, async () => ({
		...receipt,
		error: "Upload unconfirmed",
	}));
	const request = post("deploy", {
		kind: "todo",
		provider: "cloudflare",
		consent: true,
	});
	const { id, verified } = await (await visitor(request)).json();
	expect(verified).toBe(false);
	expect(await (await visitor(post("claim", { id }))).json()).toEqual({
		url: receipt.claimUrl,
	});
	expect(await (await visitor(post("verify", { id }))).json()).toMatchObject({
		verified: false,
	});
});

it("packages executable private Workers with separate permissions and no plaintext access key", async () => {
	for (const kind of ["gateway", "sandbox"] as const) {
		const key = crypto.randomUUID();
		const id = crypto.randomUUID();
		const code = await artifact(kind, "cloudflare", id, key);
		expect(code).not.toContain(key);
		const module = await import(
			/* @vite-ignore */ "data:text/javascript;base64," +
				Buffer.from(code).toString("base64")
		);
		const run = (path: string, body: JsonObject) =>
			module.default.fetch(
				new Request("https://example.workers.dev/" + path, {
					method: "POST",
					body: JSON.stringify(body),
					headers: { authorization: "Bearer " + key },
				}),
			);
		expect(await (await run("health", {})).json()).toEqual({ id, kind });
		const pick = await run("run", { sizes: [18, 9], preference: "economy" });
		const calc = await run("run", { kind: "isolate" });
		if (kind === "gateway") {
			expect(await pick.json()).toEqual({ index: 1 });
			expect(calc.ok).toBe(false);
		} else {
			expect(await calc.json()).toMatchObject({
				provider: "cloudflare",
				output: "3 orders, $39 total",
			});
			expect(pick.ok).toBe(false);
		}
	}
});

it("keeps approvals and claim links separate for every app on each compatible host", async () => {
	const upload = vi.fn(
		async ({ provider }: CloudSource & { provider: Provider }) => ({
			...receipt,
			claimUrl:
				provider === "netlify"
					? "https://app.netlify.com/drop/example#drop_token=private"
					: receipt.claimUrl,
		}),
	);
	const visitor = liveSession(origin, upload);
	const deploy = (
		kind: string,
		provider: Provider,
		consent: boolean,
		seed: number[] = [],
	) => visitor(post("deploy", { kind, provider, consent, seed }));
	for (const kind of ["todo", "hello", "native", "workerd", "agent"]) {
		for (const provider of ["cloudflare", "netlify"] as const) {
			expect((await deploy(kind, provider, false)).ok).toBe(false);
		}
	}
	expect((await deploy("workerd", "netlify", true)).ok).toBe(false);
	expect((await deploy("workerd", "cloudflare", true, [2, 9])).ok).toBe(false);
	expect((await deploy("native", "cloudflare", true, [-1])).ok).toBe(false);
	expect((await deploy("native", "netlify", true, [1.5])).ok).toBe(false);
	expect((await deploy("android", "cloudflare", true)).ok).toBe(false);
	expect(upload).not.toHaveBeenCalled();
	for (const [kind, provider] of [
		["workerd", "cloudflare"],
		["native", "cloudflare"],
		["native", "netlify"],
		["agent", "cloudflare"],
		["agent", "netlify"],
		["hello", "cloudflare"],
		["hello", "netlify"],
	] as const) {
		const response = await deploy(
			kind,
			provider,
			true,
			kind === "workerd" ? [2, 1] : kind === "native" ? [3] : [],
		);
		const copy = await response.json();
		expect(copy).toMatchObject({ kind, provider, verified: false });
		expect((await visitor(post("access", { id: copy.id }))).ok).toBe(false);
		expect((await visitor(post("claim", { id: copy.id }))).ok).toBe(true);
	}
	expect(upload.mock.calls).toHaveLength(7);
	expect(upload.mock.calls[0]?.[0]).toMatchObject({
		bookings: true,
		source: expect.stringContaining('"/early":2,"/late":1'),
	});
	expect(upload.mock.calls[1]?.[0]).toHaveProperty("wasmModule");
	expect(upload.mock.calls[2]?.[0].source).toContain("WebAssembly.instantiate");
	expect(upload.mock.calls[4]?.[0].source).toContain("<details open>");
	for (const call of upload.mock.calls.slice(5)) {
		expect(call[0].source).toContain("handlers.greet");
	}
	expect(await (await visitor(post("list"))).text()).not.toContain("private");
});
