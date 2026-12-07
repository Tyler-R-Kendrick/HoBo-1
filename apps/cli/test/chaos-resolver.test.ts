import {
	CLOUDFLARE_R2_PRODUCT_ID,
	cloudflareResolverRegistry,
} from "@hobo/cloud-cloudflare";
import { parseResolveRequest } from "@hobo/core";
import { chaosTransport } from "@hobo/testing-core";
import { beforeEach, describe, expect, it } from "vitest";
import type { JsonObject, JsonValue } from "../src/json.js";

const CREDENTIAL_REF = "env://CLOUDFLARE_API_TOKEN";
const TOKEN = "cf-secret-token-value";

function account() {
	const buckets = new Map<string, JsonObject>();
	const json = (status: number, body: JsonValue) => ({
		status,
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const missing = () =>
		json(404, {
			success: false,
			errors: [{ code: 10006, message: "not found" }],
			messages: [],
			result: null,
		});
	const transport = async (request: {
		method: string;
		url: string;
		body?: string;
	}) => {
		const path = new URL(request.url).pathname;
		const match = path.match(/\/r2\/buckets(?:\/([^/]+))?$/);
		if (match === null) return missing();
		const name = match[1];
		if (request.method === "GET" && name !== undefined) {
			const found = buckets.get(name);
			return found === undefined
				? missing()
				: json(200, { success: true, errors: [], messages: [], result: found });
		}
		if (request.method === "POST" && name === undefined) {
			// SAFETY: assertion required at this I/O or test boundary.
			const parsed = JSON.parse(request.body ?? "{}") as { name: string };
			const created = {
				name: parsed.name,
				location: "WNAM",
				storage_class: "Standard",
			};
			buckets.set(parsed.name, created);
			return json(200, {
				success: true,
				errors: [],
				messages: [],
				result: created,
			});
		}
		if (request.method === "DELETE" && name !== undefined) {
			return buckets.delete(name)
				? json(200, { success: true, errors: [], messages: [], result: null })
				: missing();
		}
		return missing();
	};
	// SAFETY: assertion required at this I/O or test boundary.
	return { buckets, transport: transport as never };
}

function resolver() {
	return cloudflareResolverRegistry({
		accountId: "acct-chaos",
		resolveCredential: async (ref: string) => {
			if (ref !== CREDENTIAL_REF) throw new Error(`unregistered ref ${ref}`);
			return TOKEN;
		},
	}).get(CLOUDFLARE_R2_PRODUCT_ID);
}

const request = () =>
	parseResolveRequest({
		ref: {
			slot: "bucket",
			productId: CLOUDFLARE_R2_PRODUCT_ID,
			logicalId: "assets",
		},
		desired: { name: "assets" },
		credentialRef: CREDENTIAL_REF,
	});

const REFUSAL = {
	"network-error": "chaos: connection reset by peer",
	timeout: "chaos: request exceeded 15000ms deadline",
	"server-error":
		'r2 create bucket assets: Cloudflare response has no boolean "success" field, so it is not the documented v4 envelope (status 500)',
	"rate-limited":
		'r2 create bucket assets: Cloudflare response has no boolean "success" field, so it is not the documented v4 envelope (status 429)',
	"malformed-body":
		"r2 create bucket assets: Cloudflare returned a status 200 body that is not JSON, so the outcome of the call is unknown and it is refused rather than assumed; retry, and if it repeats the API contract has changed",
	"truncated-body":
		"r2 create bucket assets: Cloudflare returned a status 200 body that is not JSON, so the outcome of the call is unknown and it is refused rather than assumed; retry, and if it repeats the API contract has changed",
};

describe("chaos: the resolver plane under fault", () => {
	let real: ReturnType<typeof account>;
	beforeEach(() => {
		real = account();
	});

	it.each([
		["network-error"],
		["timeout"],
		["server-error"],
		["rate-limited"],
		["malformed-body"],
	] as const)("a %s during create never reports success, and the retry still converges", async (fault) => {
		const r2 = resolver();
		expect(r2).toBeDefined();
		if (r2 === undefined) return;

		const chaos = chaosTransport(real.transport, [{ at: 1, fault }]);
		await expect(r2.reconcile(request(), chaos.transport)).rejects.toThrow(
			REFUSAL[fault],
		);
		expect(chaos.fired).toHaveLength(1);

		const retry = await r2.reconcile(request(), real.transport);
		expect(real.buckets.size).toBe(1);
		expect(retry.physicalId).toBe("assets");
	});

	it("a fault AFTER the provider applied the write does not duplicate on retry", async () => {
		const r2 = resolver();
		if (r2 === undefined) return;

		const chaos = chaosTransport(real.transport, [
			{ at: 1, fault: "truncated-body" },
		]);
		await expect(r2.reconcile(request(), chaos.transport)).rejects.toThrow(
			REFUSAL["truncated-body"],
		);

		expect(real.buckets.size).toBe(1);

		const retry = await r2.reconcile(request(), real.transport);
		expect(real.buckets.size).toBe(1);
		expect(retry.physicalId).toBe("assets");

		expect(retry.action).not.toBe("create");
	});

	it("repeated faults never accumulate resources", async () => {
		const r2 = resolver();
		if (r2 === undefined) return;
		for (const fault of ["network-error", "server-error", "timeout"] as const) {
			const chaos = chaosTransport(real.transport, [{ at: 1, fault }]);
			await expect(r2.reconcile(request(), chaos.transport)).rejects.toThrow(
				REFUSAL[fault],
			);
		}
		await r2.reconcile(request(), real.transport);
		expect(real.buckets.size).toBe(1);
	});

	it("never leaks the credential in a faulted refusal", async () => {
		const r2 = resolver();
		if (r2 === undefined) return;
		const chaos = chaosTransport(real.transport, [
			{ at: 1, fault: "server-error" },
		]);
		await r2.reconcile(request(), chaos.transport).then(
			() => expect.unreachable("expected a refusal"),
			(error: Error) => {
				expect(String(error)).not.toContain(TOKEN);
			},
		);
	});

	it("is deterministic: the same plan fires the same faults", async () => {
		const r2 = resolver();
		if (r2 === undefined) return;
		const runs: string[] = [];
		for (let pass = 0; pass < 3; pass += 1) {
			const fresh = account();
			const chaos = chaosTransport(fresh.transport, [
				{ at: 1, fault: "network-error" },
			]);
			await r2.reconcile(request(), chaos.transport).catch(() => undefined);
			runs.push(chaos.calls.map((call) => call.method).join(","));
		}
		expect(new Set(runs).size).toBe(1);
	});
});
