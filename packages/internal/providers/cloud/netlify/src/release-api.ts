import { type JsonObject, parseJsonValue } from "@hobo/core/json";
import { isJsonObject, isJsonString } from "@hobo/core/json-value";
import { parseSecretRef } from "@hobo/secrets-locators";
import { NETLIFY_API_BASE } from "./client.js";
import { conflict, identifier, ReleaseError } from "./release-files.js";
import type { NetlifyResolverOptions } from "./resolvers.js";
import {
	createFetchTransport,
	createGuardedTransport,
	DEFAULT_TRANSPORT_POLICY,
	type TransportMethod,
} from "./transport.js";

export type NetlifyReleaseTarget = Readonly<{
	accountId: string;
	siteId: string;
	alias: string;
	credentialRef: string;
}>;

export type ApiOptions = NetlifyReleaseTarget &
	Pick<NetlifyResolverOptions, "resolveCredential"> &
	Readonly<{ fetchImpl: typeof globalThis.fetch }>;

const policy = {
	...DEFAULT_TRANSPORT_POLICY,
	allowedPathPrefixes: ["/api/v1/sites/", "/api/v1/deploys/"],
	maxResponseBytes: 8 * 1024 * 1024,
};

export function record(value: ReturnType<typeof parseJsonValue>): JsonObject {
	if (!isJsonObject(value)) throw new ReleaseError("unknown");
	return value;
}

export async function releaseApi(options: ApiOptions) {
	const site = `/sites/${identifier(options.siteId)}`;
	identifier(options.accountId);
	if (
		!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/u.test(options.alias)
	)
		conflict();
	parseSecretRef(options.credentialRef);
	const token = await options.resolveCredential(options.credentialRef);
	if (!token.trim()) throw new ReleaseError("denied");

	async function send(
		method: TransportMethod,
		path: string,
		body?: string | Uint8Array<ArrayBuffer>,
	) {
		const binary = body instanceof Uint8Array;
		const transport = createGuardedTransport(
			createFetchTransport({
				fetchImpl: binary
					? (url, init) => options.fetchImpl(url, { ...init, body })
					: options.fetchImpl,
			}),
			policy,
		);
		const response = await transport.request({
			method,
			url: `${NETLIFY_API_BASE}/api/v1${path}`,
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json",
				"content-type": binary
					? "application/octet-stream"
					: "application/json",
			},
			timeoutMs: policy.timeoutMs,
			maxResponseBytes: policy.maxResponseBytes,
			...(body === undefined || binary ? undefined : { body }),
		});
		if (response.status === 404 || response.status === 410)
			throw new ReleaseError("unavailable");
		if (response.status === 409 || response.status === 412) conflict();
		if (response.status !== 200 && response.status !== 201)
			throw new ReleaseError("unknown");
		if (
			path.endsWith("/files") &&
			response.headers.link?.includes('rel="next"')
		)
			throw new ReleaseError("unknown");
		return parseJsonValue(response.body);
	}

	async function inspect() {
		const info = record(await send("GET", site));
		if (
			!isJsonString(info.account_id) ||
			!isJsonString(info.id) ||
			!isJsonString(info.ssl_url) ||
			!isJsonString(info.name)
		)
			throw new ReleaseError("unknown");
		if (
			info.account_id !== options.accountId ||
			info.id !== options.siteId ||
			info.ssl_url !== options.alias
		)
			conflict();
		const settings = info.build_settings;
		if (!isJsonObject(settings) && settings !== null)
			throw new ReleaseError("unknown");
		if (
			(info.git_provider ||
				settings?.repo_url ||
				settings?.repo_path ||
				settings?.provider ||
				settings?.repo_id) &&
			settings?.stop_builds !== true
		)
			conflict();
		const published = info.published_deploy;
		const name = identifier(info.name);
		if (
			options.alias !== `https://${name}.netlify.app` &&
			info.custom_domain !== new URL(options.alias).hostname
		)
			conflict();
		if (published === null) return { name, currentDeployId: null };
		if (
			!isJsonObject(published) ||
			!isJsonString(published.id) ||
			!isJsonString(published.site_id) ||
			published.state !== "ready"
		)
			throw new ReleaseError("unknown");
		if (published.site_id !== options.siteId || published.locked === true)
			conflict();
		return { name, currentDeployId: identifier(published.id) };
	}

	function scoped(deploy: JsonObject, expectedId?: string) {
		if (!isJsonString(deploy.id) || !isJsonString(deploy.site_id))
			throw new ReleaseError("unknown");
		if (
			(expectedId && deploy.id !== expectedId) ||
			deploy.site_id !== options.siteId
		)
			conflict();
		return identifier(deploy.id);
	}

	async function retained(id: string) {
		const data = record(await send("GET", `${site}/deploys/${identifier(id)}`));
		scoped(data, id);
		if (!isJsonString(data.state)) throw new ReleaseError("unknown");
		if (
			data.state === "error" ||
			data.state === "removed" ||
			data.state === "expired" ||
			data.state === "canceled" ||
			data.deleted_at ||
			data.skipped
		)
			throw new ReleaseError("unavailable");
		return data;
	}
	async function assertCurrent(expected: string | null) {
		if ((await inspect()).currentDeployId !== expected) conflict();
	}
	return { site, send, inspect, assertCurrent, scoped, retained };
}
