import { parseTenantId } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { createCloudflareDnsProvider } from "../src/dns.js";
import {
	CLOUDFLARE_API_ALLOWED_HOSTS,
	CLOUDFLARE_API_ALLOWED_PATH_PREFIXES,
} from "../src/transport.js";

const tenant = parseTenantId("tenant");
const zone = "example.test";
const record = {
	name: "app.example.test",
	type: "CNAME",
	content: "gateway.example.test",
	gatewayTarget: true,
} as const;
const first = { id: "rec1", ...record };
const second = {
	id: "rec2",
	...record,
	type: "TXT",
	content: "proof",
	ttl: 60,
};
const info = { page: 1, per_page: 1, count: 1, total_count: 2, total_pages: 2 };
const pageOne = { success: true, result: [first], result_info: info };
const pageTwo = {
	success: true,
	result: [second],
	result_info: { ...info, page: 2 },
};

function providerWithZone(
	options: { zoneId?: string },
	...responses: (JsonValue | Response)[]
) {
	const calls: string[] = [];
	const provider = createCloudflareDnsProvider({
		apiToken: "test",
		...options,
		fetchImpl: async (input, init) => {
			const url = new URL(String(input));
			calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
			const reply = responses.shift() ?? { success: true, result: [] };
			return reply instanceof Response ? reply : Response.json(reply);
		},
	});
	return { provider, calls };
}

function inventory(...responses: (JsonValue | Response)[]) {
	return providerWithZone({ zoneId: "zone-1" }, ...responses);
}

describe("Cloudflare DNS inventory", () => {
	it("defaults to the Cloudflare client v4 API inside the transport allowlist", async () => {
		const urls: URL[] = [];
		const provider = createCloudflareDnsProvider({
			apiToken: "test",
			fetchImpl: async (input) => {
				urls.push(new URL(String(input)));
				return Response.json({ success: true, result: [{ id: "zone-1" }] });
			},
		});
		await expect(provider.resolveZoneId(zone)).resolves.toBe("zone-1");
		expect(urls.map(String)).toEqual([
			"https://api.cloudflare.com/client/v4/zones?name=example.test&status=active",
		]);
		for (const url of urls) {
			expect(CLOUDFLARE_API_ALLOWED_HOSTS).toContain(url.hostname);
			expect(
				CLOUDFLARE_API_ALLOWED_PATH_PREFIXES.some((prefix) =>
					url.pathname.startsWith(prefix),
				),
			).toBe(true);
		}
	});

	it("keeps every page and its record types, including a later TXT proof", async () => {
		const result = Array.from({ length: 100 }, (_, index) => ({
			...first,
			id: `web-${index}`,
			name: `web-${index}.example.test`,
		}));
		const pagination = { per_page: 100, total_count: 101, total_pages: 2 };
		const { provider, calls } = inventory(
			{
				success: true,
				result,
				result_info: { ...pagination, page: 1, count: 100 },
			},
			{ ...pageTwo, result_info: { ...pagination, page: 2, count: 1 } },
		);
		const listed = await provider.list(tenant, zone);
		expect(listed).toHaveLength(101);
		expect(listed.at(0)).toEqual({ ...record, name: result[0]?.name });
		expect(listed.at(-1)).toEqual({
			...record,
			type: "TXT",
			content: "proof",
			ttl: 60,
		});
		expect(calls).toEqual([
			"GET /client/v4/zones/zone-1/dns_records?per_page=100",
			"GET /client/v4/zones/zone-1/dns_records?per_page=100&page=2",
		]);
	});

	it.each<[string, JsonValue]>([
		["missing metadata", { success: true, result: [second] }],
		["stale page", pageOne],
		["repeated id", { ...pageTwo, result: [first] }],
		["missing row", { ...pageTwo, result: [] }],
		[
			"inconsistent page count",
			{ ...pageTwo, result_info: { ...pageTwo.result_info, total_pages: 1 } },
		],
		[
			"new total",
			{
				...pageTwo,
				result_info: { ...pageTwo.result_info, total_count: 3, total_pages: 3 },
			},
		],
		["failed response", { ...pageTwo, success: false }],
	])("discards the entire inventory on a later %s", async (_, next) => {
		const { provider, calls } = inventory(pageOne, next);
		await expect(provider.list(tenant, zone)).rejects.toThrow(/cloudflare/i);
		expect(calls).toHaveLength(2);
	});

	it("refuses a full page without a continuation decision", async () => {
		const result = Array.from({ length: 100 }, (_, index) => ({
			...first,
			id: `rec${index}`,
		}));
		const { provider } = inventory({ success: true, result });
		await expect(provider.list(tenant, zone)).rejects.toThrow(/cloudflare/i);
	});

	it.each<[string, JsonValue]>([
		["missing success", { result: [] }],
		["missing result", { success: true }],
		["failed envelope", { success: false, result: [] }],
		[
			"error inside success",
			{ success: true, errors: [{ message: "failed" }], result: [] },
		],
		[
			"false absence",
			{ ...pageOne, result: [], result_info: { ...info, count: 0 } },
		],
		[
			"fractional page count",
			{ ...pageOne, result_info: { ...info, total_pages: 1.5 } },
		],
		["ambiguous pages", pageOne],
		[
			"multiple matches",
			{ success: true, result: [first, { ...first, id: "rec2" }] },
		],
		["wrong type", { success: true, result: [second] }],
		[
			"wrong name",
			{ success: true, result: [{ ...first, name: "other.example.test" }] },
		],
		["unsafe id", { success: true, result: [{ ...first, id: "../other" }] }],
	])("issues no write for %s", async (_, lookup) => {
		const { provider, calls } = inventory(lookup, lookup);
		await expect(provider.upsert(tenant, zone, record)).rejects.toThrow(
			/cloudflare/i,
		);
		await expect(
			provider.remove(tenant, zone, record.name, record.type),
		).rejects.toThrow(/cloudflare/i);
		expect(calls).toEqual(
			Array(2).fill(
				"GET /client/v4/zones/zone-1/dns_records?type=CNAME&name=app.example.test",
			),
		);
	});

	it("refuses to cache a zone from a multi-page lookup before creating records", async () => {
		const { provider, calls } = providerWithZone(
			{},
			{ success: true, result: [{ id: "zone-1" }], result_info: info },
			{ success: true, result: [{ id: "zone-2" }] },
		);
		await expect(provider.upsert(tenant, zone, record)).rejects.toThrow(
			/cloudflare/i,
		);
		await expect(provider.resolveZoneId(zone)).resolves.toBe("zone-2");
		expect(calls).toEqual(
			Array(2).fill("GET /client/v4/zones?name=example.test&status=active"),
		);
	});

	it("reconciles a lost create, update or delete reply with a fresh lookup and no second write", async () => {
		const absent = { success: true, result: [] };
		const present = { success: true, result: [{ ...first, ttl: 300 }] };
		const replacement = { ...record, content: "new.example.test", ttl: 60 };
		const updated = {
			success: true,
			result: [{ ...replacement, id: first.id }],
		};
		const { provider, calls } = inventory(
			absent,
			new Response("{"),
			present,
			present,
			new Response("{"),
			updated,
			updated,
			new Response("{"),
			absent,
		);
		await provider.upsert(tenant, zone, record);
		await provider.upsert(tenant, zone, replacement);
		await provider.remove(tenant, zone, record.name, record.type);
		const lookup =
			"GET /client/v4/zones/zone-1/dns_records?type=CNAME&name=app.example.test";
		expect(calls).toEqual([
			lookup,
			"POST /client/v4/zones/zone-1/dns_records",
			lookup,
			lookup,
			"PUT /client/v4/zones/zone-1/dns_records/rec1",
			lookup,
			lookup,
			"DELETE /client/v4/zones/zone-1/dns_records/rec1",
			lookup,
		]);
	});

	it.each<[string, JsonValue]>([
		["a failed read", { success: false, result: [first] }],
		["an ambiguous read", pageOne],
		[
			"a different id",
			{ success: true, result: [{ ...first, id: "rec2", ttl: 300 }] },
		],
		[
			"a different target",
			{
				success: true,
				result: [{ ...first, content: "other.example.test", ttl: 300 }],
			},
		],
		["a missing TTL", { success: true, result: [first] }],
		["a different TTL", { success: true, result: [{ ...first, ttl: 60 }] }],
		[
			"a proxied record",
			{ success: true, result: [{ ...first, ttl: 300, proxied: true }] },
		],
		[
			"a different owner",
			{ success: true, result: [{ ...first, ttl: 300, comment: "other" }] },
		],
	])("refuses to infer a successful update from %s", async (_, observed) => {
		const { provider, calls } = inventory(
			{ success: true, result: [first] },
			new Response("{"),
			observed,
		);
		await expect(provider.upsert(tenant, zone, record)).rejects.toThrow(
			/cloudflare/i,
		);
		expect(calls.map((call) => call.split(" ")[0])).toEqual([
			"GET",
			"PUT",
			"GET",
		]);
	});

	it("requires actual absence after an unreadable delete reply", async () => {
		const present = { success: true, result: [first] };
		const { provider, calls } = inventory(present, new Response("{"), present);
		await expect(
			provider.remove(tenant, zone, record.name, record.type),
		).rejects.toThrow(/delete failed/);
		expect(calls).toHaveLength(3);
	});

	it("does not acknowledge a rejected create, replacement or cleanup", async () => {
		const empty = {
			success: true,
			result: [],
			result_info: { ...info, count: 0, total_count: 0, total_pages: 0 },
		};
		const one = {
			success: true,
			result: [{ ...first, name: "APP.example.test." }],
			result_info: { ...info, total_count: 1, total_pages: 1 },
		};
		const failure = { success: false, errors: [{ message: "denied" }] };
		const { provider, calls } = inventory(
			empty,
			failure,
			one,
			failure,
			one,
			failure,
		);
		await expect(provider.upsert(tenant, zone, record)).rejects.toThrow(
			/create failed/,
		);
		await expect(provider.upsert(tenant, zone, record)).rejects.toThrow(
			/upsert failed/,
		);
		await expect(
			provider.remove(tenant, zone, record.name, record.type),
		).rejects.toThrow(/delete failed/);
		expect(calls).toHaveLength(6);
		expect(calls.filter((call) => !call.startsWith("GET "))).toEqual([
			"POST /client/v4/zones/zone-1/dns_records",
			"PUT /client/v4/zones/zone-1/dns_records/rec1",
			"DELETE /client/v4/zones/zone-1/dns_records/rec1",
		]);
	});
});
