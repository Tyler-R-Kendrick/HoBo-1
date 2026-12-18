import type { DnsProvider, DnsRecord, DnsRecordType } from "@hobo/core";
import { cloneAsJson, isJsonObject, type JsonValue } from "@hobo/core/json";
import {
	checkDnsInventoryPage,
	checkDnsMutationAck,
	checkDnsZoneLookup,
} from "./_generated/cue/data_models/parse.js";
import type {
	DnsInventoryRecord,
	DnsPagination,
} from "./_generated/cue/data_models/types.js";
import { redactCloudflareText } from "./resolvers.js";
import {
	CLOUDFLARE_API_BASE_PATH,
	CLOUDFLARE_API_ORIGIN,
} from "./transport.js";

export interface CloudflareDnsProviderOptions {
	/** API token with Zone.DNS edit. Never log. */
	readonly apiToken: string;
	/** Zone ID (preferred) or resolve via zone name. */
	readonly zoneId?: string;
	readonly apiBase?: string;
	readonly fetchImpl?: typeof fetch;
}

const pageSize = 100;

function canonicalName(name: string): string {
	return name.toLowerCase().replace(/\.$/, "");
}

function checkPagination(
	info: DnsPagination | undefined,
	first: DnsPagination | undefined,
	page: number,
	count: number,
	seen: number,
): number {
	if (!info) {
		if (page === 1 && count < pageSize) return count;
		throw new Error("cloudflare: missing DNS pagination");
	}
	const { per_page: size, total_count: total, total_pages: pages } = info;
	if (
		info.page !== page ||
		info.count !== count ||
		count !== Math.min(size, total - seen) ||
		(pages !== Math.ceil(total / size) && !(total === 0 && pages === 1)) ||
		(first && (size !== first.per_page || total !== first.total_count))
	) {
		throw new Error("cloudflare: inconsistent DNS pagination");
	}
	return total;
}

/**
 * Cloudflare DNS provider via REST API (no SDK hard dependency).
 * Credentials are never written into record content or logs by this module.
 */
export function createCloudflareDnsProvider(
	options: CloudflareDnsProviderOptions,
): DnsProvider & {
	readonly kind: "cloudflare";
	resolveZoneId(zone: string): Promise<string>;
} {
	const base = (
		options.apiBase ?? `${CLOUDFLARE_API_ORIGIN}${CLOUDFLARE_API_BASE_PATH}`
	).replace(/\/$/, "");
	const fetchImpl = options.fetchImpl ?? fetch;
	const zoneCache = new Map<string, string>();

	async function api(
		path: string,
		init: RequestInit = {},
	): Promise<{ ok: boolean; status: number; body: JsonValue }> {
		const headers = new Headers(init.headers);
		headers.set("Authorization", `Bearer ${options.apiToken}`);
		headers.set("Content-Type", "application/json");
		const res = await fetchImpl(`${base}${path}`, { ...init, headers });
		// SAFETY: assertion required at this I/O or test boundary.
		const body = cloneAsJson(await res.json().catch(() => ({})));
		return { ok: res.ok, status: res.status, body };
	}

	async function mutate(
		path: string,
		method: "POST" | "PUT" | "DELETE",
		confirmEffect: () => Promise<boolean>,
		payload?: JsonValue,
	): Promise<void> {
		const init: RequestInit = { method };
		if (payload !== undefined) init.body = JSON.stringify(payload);
		const res = await api(path, init);
		if (res.ok && checkDnsMutationAck(res.body).ok) return;
		if (
			res.ok &&
			isJsonObject(res.body) &&
			Object.keys(res.body).length === 0 &&
			(await confirmEffect())
		)
			return;
		const action = { POST: "create", PUT: "upsert", DELETE: "delete" }[method];
		const detail = isJsonObject(res.body)
			? (res.body.errors ?? res.body)
			: res.body;
		const reason = redactCloudflareText(
			JSON.stringify(detail).replaceAll(options.apiToken, "[redacted]"),
		);
		throw new Error(`cloudflare ${action} failed (${res.status}): ${reason}`);
	}

	async function resolveZoneId(zone: string): Promise<string> {
		if (options.zoneId) return options.zoneId;
		const cached = zoneCache.get(zone);
		if (cached) return cached;
		const res = await api(
			`/zones?name=${encodeURIComponent(zone)}&status=active`,
		);
		const parsed = checkDnsZoneLookup(res.body);
		if (
			!res.ok ||
			!parsed.ok ||
			checkPagination(
				parsed.value.result_info,
				undefined,
				1,
				parsed.value.result.length,
				0,
			) !== 1
		) {
			throw new Error(
				`cloudflare: could not resolve zone id for ${zone} (status ${res.status})`,
			);
		}
		const [{ id, name }] = parsed.value.result;
		if (name && canonicalName(name) !== canonicalName(zone)) {
			throw new Error("cloudflare: zone lookup returned a different zone");
		}
		zoneCache.set(zone, id);
		return id;
	}

	async function records(
		zoneId: string,
		lookup?: Pick<DnsRecord, "name" | "type">,
	): Promise<DnsInventoryRecord[]> {
		const path = `/zones/${zoneId}/dns_records?${
			lookup
				? `type=${lookup.type}&name=${encodeURIComponent(lookup.name)}`
				: `per_page=${pageSize}`
		}`;
		const context = lookup
			? `cloudflare: dns lookup for ${lookup.type} ${lookup.name}`
			: "cloudflare list";
		const byId = new Map<string, DnsInventoryRecord>();
		let first: DnsPagination | undefined;
		for (let page = 1; ; page++) {
			const res = await api(page === 1 ? path : `${path}&page=${page}`);
			if (!res.ok) throw new Error(`${context} failed (${res.status})`);
			const parsed = checkDnsInventoryPage(res.body);
			if (!parsed.ok) {
				const refusal = lookup
					? 'refusing to treat an unreadable response as "record absent"'
					: "refusing to report an unreadable response as an empty zone";
				throw new Error(
					`${context} returned a body with no record list; ${refusal}`,
				);
			}
			const { result, result_info: info } = parsed.value;
			const total = checkPagination(
				info,
				first,
				page,
				result.length,
				byId.size,
			);
			first ??= info;
			if (lookup && total > 1) throw new Error(`${context} is ambiguous`);
			for (const row of result) {
				if (byId.has(row.id))
					throw new Error(`${context} repeated a record id`);
				byId.set(row.id, row);
			}
			if (byId.size === total) return [...byId.values()];
		}
	}

	/**
	 * Looks a record up, or refuses to answer.
	 *
	 * The `null` return means one specific thing — *the provider told us there
	 * is no such record* — and it must not be reachable any other way. Every
	 * caller treats `null` as licence to create, so any path that reaches it
	 * without a readable answer turns a bad minute at Cloudflare into a
	 * duplicate DNS record on every retry.
	 *
	 * Two ways that used to happen, both found by the pact chaos matrix. A
	 * non-2xx (a 500, a 429) parses to an error envelope with no `result`, and
	 * optional chaining read that as "no records". A 200 whose body was
	 * truncated or corrupted fails `res.json()`, which `api` softens to `{}` —
	 * also no `result`, also read as "no records". A response we could not read
	 * is not evidence of absence, so both now throw and let the caller retry.
	 */
	async function findRecord(
		zoneId: string,
		name: string,
		type: DnsRecordType,
	): Promise<DnsInventoryRecord | null> {
		const [hit] = await records(zoneId, { name, type });
		if (
			hit &&
			(hit.type !== type || canonicalName(hit.name) !== canonicalName(name))
		) {
			throw new Error("cloudflare: dns lookup returned a different record");
		}
		return hit ?? null;
	}

	return {
		kind: "cloudflare",
		resolveZoneId,
		async upsert(tenantId, zone, record) {
			void tenantId;
			const zoneId = await resolveZoneId(zone);
			const existing = await findRecord(zoneId, record.name, record.type);
			const payload = {
				type: record.type,
				name: record.name,
				content: record.content,
				ttl: record.ttl ?? 300,
				proxied: false,
				comment: "hobo-managed",
			};
			const path = `/zones/${zoneId}/dns_records`;
			return mutate(
				existing ? `${path}/${existing.id}` : path,
				existing ? "PUT" : "POST",
				async () => {
					const observed = await findRecord(zoneId, payload.name, payload.type);
					return (
						observed !== null &&
						(!existing || observed.id === existing.id) &&
						observed.content === payload.content &&
						observed.ttl === payload.ttl &&
						(observed.proxied === undefined ||
							observed.proxied === payload.proxied) &&
						(observed.comment === undefined ||
							observed.comment === payload.comment)
					);
				},
				payload,
			);
		},
		async remove(tenantId, zone, name, type) {
			void tenantId;
			const zoneId = await resolveZoneId(zone);
			const existing = await findRecord(zoneId, name, type);
			if (!existing) return;
			return mutate(
				`/zones/${zoneId}/dns_records/${existing.id}`,
				"DELETE",
				async () => (await findRecord(zoneId, name, type)) === null,
			);
		},
		async list(tenantId, zone): Promise<readonly DnsRecord[]> {
			void tenantId;
			const zoneId = await resolveZoneId(zone);
			const inventory = await records(zoneId);
			return inventory.map((r) => ({
				name: r.name,
				// SAFETY: assertion required at this I/O or test boundary.
				type: r.type as DnsRecordType,
				content: r.content,
				...(r.ttl !== undefined ? { ttl: r.ttl } : undefined),
				gatewayTarget: true,
			}));
		},
	};
}
