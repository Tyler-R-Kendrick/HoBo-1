import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { RuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CloudflareFetch,
	type CloudflareFetchResponse,
	createComposedHoboCli,
	createDefaultYardRuntime,
	type VercelFetch,
	type VercelFetchResponse,
} from "../src/index.js";

const HELLO_BINDLE = {
	schema: "hobo.manifest/v1",
	componentHost: { kind: "wasmtime", version: "1.0.0" },
	resources: {
		service: {
			type: "component.v1",
			image: "oci://registry.example.com/hello-bindle@sha256:abc123",
			runtime: "wasm",
			exports: ["wasi:http/incoming-handler"],
			bind: ["sessions", "assets"],
		},
		sessions: { type: "data.v1", port: "kv" },
		assets: { type: "data.v1", port: "objectStore" },
	},
};

interface VercelCall {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string;
}

interface CloudflareCall {
	url: string;
	method: string;
	headers: Record<string, string>;
}

let openStores: RuntimeLocalEventStore[] = [];
afterEach(() => {
	for (const store of openStores) store.close();
	openStores = [];
});

async function withProject(
	callback: (cwd: string) => Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(path.join(tmpdir(), "hobo-live-e2e-"));
	await writeFile(
		path.join(dir, "hobo.bindle.json"),
		`${JSON.stringify(HELLO_BINDLE, null, 2)}\n`,
	);
	try {
		await callback(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function recordingVercelFetch() {
	const calls: VercelCall[] = [];
	const fetch: VercelFetch = async (url, init) => {
		calls.push({
			url,
			method: init.method,
			headers: init.headers,
			body: init.body ?? "",
		});
		const response: VercelFetchResponse = {
			ok: true,
			status: 200,
			async text() {
				return JSON.stringify({
					id: "dpl_e2e",
					url: "hello-bindle-e2e.vercel.app",
				});
			},
			async json() {
				return { id: "dpl_e2e", url: "hello-bindle-e2e.vercel.app" };
			},
		};
		return response;
	};
	return { fetch, calls };
}

function recordingCloudflareFetch() {
	const calls: CloudflareCall[] = [];
	const fetch: CloudflareFetch = async (url, init) => {
		calls.push({ url, method: init.method, headers: init.headers });
		const body = url.endsWith("/workers/subdomain")
			? { result: { subdomain: "acme" }, success: true }
			: { success: true, result: {} };
		const response: CloudflareFetchResponse = {
			ok: true,
			status: 200,
			async text() {
				return JSON.stringify(body);
			},
			async json() {
				return body;
			},
		};
		return response;
	};
	return { fetch, calls };
}

describe("hobo up requires financial authority before live provider effects", () => {
	it("refuses bare Vercel credentials before any Create Deployment request", async () => {
		await withProject(async (cwd) => {
			const { fetch, calls } = recordingVercelFetch();
			const runtime = createDefaultYardRuntime({
				env: { VERCEL_TOKEN: "tok_e2e" },
				vercelFetch: fetch,
			});
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const result = await cli.run(["up", "--json"], { cwd });
			const up = JSON.parse(result.stdout) as {
				ok: boolean;
				status: string;
				code?: string;
			};

			expect(up.code).not.toBe("HOBO_CLI_STUB");
			expect(up.ok).toBe(false);
			expect(up.status).toBe("rejected");
			expect(calls).toEqual([]);
		});
	});

	it("refuses bare Cloudflare credentials before any Worker upload", async () => {
		await withProject(async (cwd) => {
			const { fetch, calls } = recordingCloudflareFetch();
			const runtime = createDefaultYardRuntime({
				env: {
					CLOUDFLARE_API_TOKEN: "cf_e2e",
					CLOUDFLARE_ACCOUNT_ID: "acct_e2e",
				},
				cloudflareFetch: fetch,
			});
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const result = await cli.run(["up", "--json"], { cwd });
			const up = JSON.parse(result.stdout) as {
				ok: boolean;
				status: string;
				code?: string;
			};

			expect(up.code).not.toBe("HOBO_CLI_STUB");
			expect(up.ok).toBe(false);
			expect(up.status).toBe("rejected");
			expect(calls).toEqual([]);
		});
	});

	it("still uses the in-memory lane when no deploy credential is present", async () => {
		await withProject(async (cwd) => {
			const runtime = createDefaultYardRuntime({ env: {} });
			openStores.push(runtime.store as RuntimeLocalEventStore);
			const cli = createComposedHoboCli({ yardRuntime: runtime });

			const result = await cli.run(["up", "--json"], { cwd });
			const up = JSON.parse(result.stdout) as { ok: boolean; status: string };

			expect(up.ok).toBe(true);
			expect(up.status).toBe("deployed");
		});
	});
});
