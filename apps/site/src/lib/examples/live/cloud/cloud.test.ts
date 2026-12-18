import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { deployCloudflare } from "./cloudflare.js";
import { deployCloud } from "./index.js";
import { deployNetlify } from "./netlify.js";

const app = "<!doctype html><title>Tasks</title>";
const worker = "export default {fetch(){return new Response('worker')}}";
const expiresAt = new Date(Date.now() + 1_800_000).toISOString();
const claim = "https://dash.cloudflare.com/claim-preview?claimToken=example";
const apiToken = "temporary-authorization";
const account = { id: "account-id", apiToken, expiresAt };
const challenge = {
	challengeToken: "challenge",
	seed: Buffer.alloc(32).toString("base64url"),
	k: 2,
	g: 2,
};

function cloudflareApi(claimUrl = claim, failUpload = false) {
	const calls: Request[] = [];
	const fetcher: typeof fetch = async (url, init) => {
		const request = new Request(url, init);
		calls.push(request);
		const path = new URL(request.url).pathname;
		const ok = (
			result: Record<
				string,
				string | boolean | number | Record<string, string>
			>,
		) => Response.json({ success: true, result });
		if (path.endsWith("/previews/challenge")) return ok(challenge);
		if (path.endsWith("/previews"))
			return ok({
				account,
				claim: {
					url: claimUrl,
					expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
				},
			});
		if (failUpload) throw new Error(apiToken);
		if (request.method === "PUT") return ok({});
		if (request.method === "POST") return ok({ enabled: true });
		return ok({ subdomain: "example" });
	};
	return { fetcher, calls };
}

describe("Cloudflare preview and claim", () => {
	it("requires affirmative consent before any provider operation", async () => {
		for (const provider of ["cloudflare", "netlify"] as const) {
			await expect(
				deployCloud({ provider, source: worker, consent: false }),
			).rejects.toThrow(/accept/i);
		}
	});
	it("runs validation inside the isolated Node worker before cloud requests", async () => {
		await expect(
			deployCloud({ provider: "cloudflare", source: "", consent: true }),
		).rejects.toThrow(/valid Worker/);
	});
	it("deploys the chosen module and returns the earlier claim deadline without a management credential", async () => {
		const { fetcher, calls } = cloudflareApi();
		const result = await deployCloudflare(
			{ source: worker, consent: true },
			fetcher,
		);
		expect(result).toMatchObject({
			claimUrl: claim,
			expiresAt,
			expirySource: "provider",
		});
		expect(result.url).toBe(
			`https://${result.deploymentId}.example.workers.dev`,
		);
		expect(JSON.stringify(result)).not.toContain(apiToken);
		expect(await calls[1]?.json()).toMatchObject({
			acceptTermsOfService: "yes",
			challengeToken: challenge.challengeToken,
		});
		const upload = calls[2];
		if (!upload) throw Error("Missing Worker upload");
		expect(upload.url).toContain("/accounts/account-id/workers/scripts/");
		expect(upload.headers.get("authorization")).toBe(`Bearer ${apiToken}`);
		expect(await upload.text()).toContain(worker);
		expect(calls.every((req) => req.redirect === "manual")).toBe(true);
	});
	it("retains the provider-issued claim on a partial upload and hides all diagnostics", async () => {
		const { fetcher } = cloudflareApi(claim, true);
		const result = await deployCloudflare(
			{ source: worker, consent: true },
			fetcher,
		);
		expect(result.claimUrl).toBe(claim);
		expect(result.url).toBeUndefined();
		expect(result.error).toBeTruthy();
		expect(JSON.stringify(result)).not.toContain(apiToken);
	});
	it("rejects dashboard origin confusion before uploading", async () => {
		const { fetcher, calls } = cloudflareApi(
			"https://other@dash.cloudflare.com/claim-preview?claimToken=invalid",
		);
		await expect(
			deployCloudflare({ source: worker, consent: true }, fetcher),
		).rejects.toThrow(/Cloudflare/);
		expect(calls).toHaveLength(2);
	});
});

const sha = createHash("sha1").update(app).digest("hex");
const drop = {
	id: "site-id",
	subdomain: "my-project",
	deploy_id: "deploy-id",
	required: [sha],
};
const ready = {
	id: "deploy-id",
	site_id: "site-id",
	ssl_url: "https://my-project.netlify.app",
	state: "ready",
};
const netlifyInput = { source: app, consent: true };
function netlifyApi(details = drop, result = ready) {
	const calls: Request[] = [];
	const fetcher: typeof fetch = async (url, init) => {
		const req = new Request(url, init);
		calls.push(req);
		if (req.url.endsWith("/drop/token"))
			return Response.json({ token: "drop-token" });
		if (req.url.endsWith("/drop")) return Response.json(details);
		if (req.method === "PUT") return new Response(null, { status: 204 });
		return Response.json(result);
	};
	return { fetcher, calls };
}

describe("Netlify anonymous static deployment", () => {
	it("publishes the requested bytes and checks the named deploy before releasing its URL", async () => {
		const { fetcher, calls } = netlifyApi();
		const result = await deployNetlify(netlifyInput, fetcher);
		expect(result).toMatchObject({
			url: ready.ssl_url,
			claimUrl: "https://app.netlify.com/drop/my-project#drop_token=drop-token",
			deploymentId: "deploy-id",
			expirySource: "estimate",
		});
		expect(calls.map((req) => req.url)).toEqual([
			"https://api.netlify.com/api/v1/drop/token",
			"https://api.netlify.com/api/v1/drop",
			"https://api.netlify.com/api/v1/deploys/deploy-id/files/index.html",
			"https://api.netlify.com/api/v1/sites/site-id/deploys/deploy-id",
		]);
		expect(await calls[1]?.json()).toMatchObject({
			files: { "index.html": sha },
			token: "drop-token",
		});
		expect(await calls[2]?.text()).toBe(app);
		expect(
			calls.every(
				(call) => call.headers.get("referer") === "https://app.netlify.com",
			),
		).toBe(true);
		expect(calls[2]?.headers.get("authorization")).toBe("Bearer drop-token");
		expect(calls[3]?.headers.get("authorization")).toBeNull();
		expect(
			calls.every(
				(req) => req.credentials === "omit" && req.redirect === "error",
			),
		).toBe(true);
	});
	it("does not publish a Worker as a static page or deploy without consent", async () => {
		const { fetcher, calls } = netlifyApi();
		await expect(
			deployNetlify({ source: worker, consent: true }, fetcher),
		).rejects.toThrow(/HTML/);
		await expect(
			deployNetlify({ source: app, consent: false }, fetcher),
		).rejects.toThrow(/accept/i);
		expect(calls).toHaveLength(0);
	});
	it("polls a newly created site without repeating creation or uploading cached files", async () => {
		const { fetcher, calls } = netlifyApi({ ...drop, required: [] });
		let reads = 0;
		const result = await deployNetlify(netlifyInput, async (url, init) => {
			if (init?.method !== "GET") return fetcher(url, init);
			if (!reads++) return new Response(null, { status: 404 });
			return Response.json({
				...ready,
				ssl_url: null,
				url: "http://my-project.netlify.app/",
			});
		});
		expect(reads).toBe(2);
		expect(calls.map((request) => request.method)).toEqual(["POST", "POST"]);
		expect(result.url).toBe(ready.ssl_url);
	});
	it("refuses untrusted upload targets, unexpected file requests and mismatched sites", async () => {
		for (const { fetcher, calls } of [
			netlifyApi({ ...drop, deploy_id: "../another" }),
			netlifyApi({ ...drop, required: ["surprise-file"] }),
			netlifyApi(drop, {
				...ready,
				ssl_url: "https://my-project.netlify.app.evil.example",
			}),
			netlifyApi(drop, { ...ready, site_id: "other" }),
		]) {
			const result = await deployNetlify(netlifyInput, fetcher);
			expect(result.url).toBeUndefined();
			expect(result.claimUrl).toContain("#drop_token=drop-token");
			expect(result.error).toBeTruthy();
			expect(
				calls.every((c) => new URL(c.url).hostname === "api.netlify.com"),
			).toBe(true);
		}
	});
	it("never relays provider errors to the caller", async () => {
		await expect(
			deployNetlify(netlifyInput, async () => {
				throw new Error("provider detail");
			}),
		).rejects.toThrow(/^Netlify/);
	});
});

it("keeps binary Wasm byte-for-byte and binds SQLite actors on first upload", async () => {
	const { fetcher, calls } = cloudflareApi();
	const wasmModule = Uint8Array.of(0, 97, 115, 109, 255, 254, 128, 0, 13, 10);
	await deployCloudflare(
		{ consent: true, source: worker, bookings: true, wasmModule },
		fetcher,
	);
	const request = calls[2];
	if (!request) throw Error("Missing Worker upload");
	const upload = await request.formData();
	const code = upload.get("app.wasm");
	const meta = upload.get("metadata");
	if (!(code instanceof Blob) || !(meta instanceof Blob))
		throw Error("Missing Worker parts");
	expect(code.type).toBe("application/wasm");
	expect(new Uint8Array(await code.arrayBuffer())).toEqual(wasmModule);
	expect(JSON.parse(await meta.text())).toMatchObject({
		bindings: [
			{ type: "durable_object_namespace", name: "SHOWS", class_name: "Show" },
		],
		migrations: { new_tag: "v1", steps: [{ new_sqlite_classes: ["Show"] }] },
	});
});
