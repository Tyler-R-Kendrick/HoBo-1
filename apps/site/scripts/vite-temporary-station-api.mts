/**
 * Same-origin APIs for Examples Temporary / anonymous hosting:
 *   CF Temporary Accounts: /api/cf-temp/*
 *   Lakebed anonymous deploy: /api/lakebed-temp/*
 *   Agent same-origin hosts: /api/anon/* (until each provider temp path greens)
 *
 * Never returns cloud API tokens to the browser. Never uses blob: as remote.
 */

import type { ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import { provisionTemporaryEnvironmentStation as provisionBrowserWasmTemp } from "../../../packages/internal/providers/cloud/browser-wasm/src/temporary-station.ts";
import { provisionTemporaryEnvironmentStation } from "../../../packages/internal/providers/cloud/cloudflare/src/temporary-station.ts";
import {
	createLakebedAnonymousCliTransport,
	type LakebedAnonymousTransport,
	provisionTemporaryEnvironmentStation as provisionLakebedTemporaryEnvironmentStation,
} from "../../../packages/internal/providers/cloud/lakebed/src/temporary-station.ts";
import {
	createNetlifyAnonymousCliTransport,
	type NetlifyAnonymousTransport,
	provisionTemporaryEnvironmentStation as provisionNetlifyTemp,
} from "../../../packages/internal/providers/cloud/netlify/src/temporary-station.ts";
import { provisionTemporaryEnvironmentStation as provisionWebernetesTemp } from "../../../packages/internal/providers/cloud/webernetes/src/temporary-station.ts";
import {
	isProviderTempId,
	PROVIDER_TEMP_API_HEADER,
	PROVIDER_TEMP_IDS,
	PROVIDER_TEMP_API_VERSION as TEMP_API_VERSION,
} from "../src/lib/examples/provider-temp-client.js";
import {
	isJsonObject,
	type JsonValue,
	jsonStringField,
	parseJsonTree,
} from "../src/lib/json-inspect.js";
import {
	type AnonProviderId,
	provisionSameOriginAnonStation,
	serveAnonHostFile,
} from "./anon-provider-host-lib.mts";

const ANON_PROVIDERS = new Set<AnonProviderId>([]);

function netlifyTempTransport(): NetlifyAnonymousTransport {
	if (process.env.HOBO_NETLIFY_TEMP_MOCK === "1") {
		return {
			async deployAnonymous({ stationId }) {
				const slug =
					stationId.replace(/[^a-z0-9-]/giu, "").slice(-24) || "anon";
				return {
					deployId: slug,
					stationUrl: `https://${slug}.netlify.app`,
					claimUrl: `https://app.netlify.com/drop/${slug}#drop_token=mock`,
				};
			},
		};
	}
	return createNetlifyAnonymousCliTransport();
}

async function provisionLocalSameOriginTemp(
	providerId: "browser-wasm" | "webernetes",
	stationId: string,
	origin: string,
): Promise<{
	stationId: string;
	stationUrl: string;
	claimUrl: string;
	expiresAt: string;
	providerId: string;
}> {
	const provisionFn =
		providerId === "browser-wasm"
			? provisionBrowserWasmTemp
			: provisionWebernetesTemp;
	const sameOrigin = await provisionSameOriginAnonStation({
		providerId,
		stationId,
		origin,
		basePath: "/HoBo",
	});
	return provisionFn({
		stationId,
		transport: {
			async provision() {
				return {
					stationUrl: sameOrigin.endpointUrl,
					claimUrl: sameOrigin.claimUrl,
				};
			},
		},
	});
}

async function provisionProviderTemp(
	providerId: string,
	stationId: string,
	origin: string,
): Promise<{
	stationId: string;
	stationUrl: string;
	claimUrl: string;
	expiresAt: string;
	providerId: string;
}> {
	switch (providerId) {
		case "browser-wasm":
		case "webernetes":
			return provisionLocalSameOriginTemp(providerId, stationId, origin);
		case "netlify": {
			return provisionNetlifyTemp({
				stationId,
				transport: netlifyTempTransport(),
			});
		}
		default:
			throw new Error(`unsupported provider-temp id: ${providerId}`);
	}
}

function lakebedTempTransport(): LakebedAnonymousTransport {
	if (process.env.HOBO_LAKEBED_TEMP_MOCK === "1") {
		return {
			async deployAnonymous({ stationId }) {
				const deployId =
					stationId.replace(/[^a-z0-9-]/giu, "").slice(-24) || "anon";
				return {
					deployId,
					stationUrl: `https://${deployId}.lakebed.app`,
					claimUrl: `https://lakebed.dev/claim/${deployId}`,
					expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
				};
			},
		};
	}
	return createLakebedAnonymousCliTransport();
}

function json(res: ServerResponse, status: number, body: JsonValue): void {
	const payload = JSON.stringify(body);
	res.statusCode = status;
	res.setHeader("content-type", "application/json; charset=utf-8");
	res.setHeader("cache-control", "no-store");
	res.end(payload);
}

async function readJsonBody(req: Connect.IncomingMessage): Promise<JsonValue> {
	const maxBodyBytes = 64 * 1024;
	let size = 0;
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		size += buffer.length;
		if (size > maxBodyBytes)
			throw new Error("request body exceeds the 64 KiB limit");
		chunks.push(buffer);
	}
	if (chunks.length === 0) return {};
	let body: JsonValue;
	try {
		body = parseJsonTree(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new Error("Invalid JSON request body");
	}
	if (
		isJsonObject(body) &&
		Object.keys(body).some((key) =>
			/^(?:api[_-]?token|token|credentials?|credentialRef|api[_-]?key|password|secret|(?:CLOUDFLARE|CF|VERCEL|NOW|NETLIFY|LAKEBED)_(?:API_)?(?:TOKEN|KEY|AUTH_TOKEN))$/iu.test(
				key,
			),
		)
	)
		throw new Error(
			"Permanent credential fields are forbidden on anonymous temporary APIs",
		);
	return body;
}

function matchCfTemp(pathname: string): "health" | "station" | null {
	const cleaned = pathname.replace(/\/+$/u, "") || "/";
	for (const base of ["/api/cf-temp", "/HoBo/api/cf-temp"]) {
		if (cleaned === base) return "health";
		if (cleaned === `${base}/station`) return "station";
	}
	return null;
}

function matchLakebedTemp(pathname: string): "health" | "station" | null {
	const cleaned = pathname.replace(/\/+$/u, "") || "/";
	for (const base of ["/api/lakebed-temp", "/HoBo/api/lakebed-temp"]) {
		if (cleaned === base) return "health";
		if (cleaned === `${base}/station`) return "station";
	}
	return null;
}

function matchProviderTemp(
	pathname: string,
):
	| { kind: "catalog" }
	| { kind: "health"; providerId: string }
	| { kind: "station"; providerId: string }
	| null {
	const cleaned = pathname.replace(/\/+$/u, "") || "/";
	for (const base of ["/api/provider-temp", "/HoBo/api/provider-temp"]) {
		if (cleaned === base) return { kind: "catalog" };
		const health = cleaned.match(new RegExp(`^${base}/([^/]+)$`, "u"));
		if (health?.[1] && isProviderTempId(health[1])) {
			return { kind: "health", providerId: health[1] };
		}
		const station = cleaned.match(new RegExp(`^${base}/([^/]+)/station$`, "u"));
		if (station?.[1] && isProviderTempId(station[1])) {
			return { kind: "station", providerId: station[1] };
		}
	}
	return null;
}

function matchAnon(
	pathname: string,
):
	| { kind: "health" }
	| { kind: "station"; providerId: AnonProviderId }
	| { kind: "host"; hostId: string; relPath: string }
	| null {
	const cleaned = pathname.replace(/\/+$/u, "") || "/";
	for (const base of ["/api/anon", "/HoBo/api/anon"]) {
		if (cleaned === base) return { kind: "health" };
		const station = cleaned.match(new RegExp(`^${base}/([^/]+)/station$`, "u"));
		// SAFETY: assertion required at this I/O boundary.
		if (station?.[1] && ANON_PROVIDERS.has(station[1] as AnonProviderId)) {
			// SAFETY: assertion required at this I/O boundary.
			return { kind: "station", providerId: station[1] as AnonProviderId };
		}
		const host = cleaned.match(
			new RegExp(`^${base}/host/([^/]+)(?:/(.*))?$`, "u"),
		);
		if (host?.[1]) {
			return {
				kind: "host",
				hostId: host[1],
				relPath: host[2] ?? "index.html",
			};
		}
	}
	return null;
}

function requestOrigin(req: Connect.IncomingMessage): string {
	const host = req.headers.host ?? "127.0.0.1:4321";
	const proto =
		host.includes("localhost") || host.startsWith("127.") ? "http" : "https";
	return `${proto}://${host}`;
}

function temporaryStationRequestHandler(): Connect.NextHandleFunction {
	return async (req, res, next) => {
		const url = new URL(req.url ?? "/", "http://127.0.0.1");
		if (req.method === "GET" && url.pathname.endsWith("/examples/index.json")) {
			res.setHeader(PROVIDER_TEMP_API_HEADER, TEMP_API_VERSION);
		}
		const anon = matchAnon(url.pathname);
		const cf = matchCfTemp(url.pathname);
		const lakebed = matchLakebedTemp(url.pathname);
		const providerTemp = matchProviderTemp(url.pathname);

		if (!anon && !cf && !lakebed && !providerTemp) {
			next();
			return;
		}

		if (req.method === "OPTIONS") {
			res.statusCode = 204;
			res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
			res.setHeader("access-control-allow-headers", "content-type");
			res.end();
			return;
		}

		if (anon?.kind === "host" && req.method === "GET") {
			const file = await serveAnonHostFile(anon.hostId, anon.relPath);
			if (!file) {
				json(res, 404, { ok: false, error: "host-not-found" });
				return;
			}
			res.statusCode = file.status;
			res.setHeader("content-type", file.contentType);
			res.setHeader("cache-control", "no-store");
			res.end(file.body);
			return;
		}

		if (anon?.kind === "health" && req.method === "GET") {
			json(res, 200, {
				ok: true,
				service: "hobo-anon-host-api",
				providers: [...ANON_PROVIDERS],
				sameOrigin: true,
			});
			return;
		}

		if (cf === "health" && req.method === "GET") {
			json(res, 200, {
				ok: true,
				apiVersion: TEMP_API_VERSION,
				service: "hobo-temporary-station-api",
				temporaryAccounts: true,
				sameOrigin: true,
			});
			return;
		}

		if (anon?.kind === "station" && req.method === "POST") {
			// SAFETY: assertion required at this I/O boundary.
			const body = await readJsonBody(req);
			const requestedStationId = jsonStringField(body, "stationId");
			const stationId =
				requestedStationId && requestedStationId.length > 0
					? requestedStationId.slice(0, 128)
					: `station:anon:${crypto.randomUUID()}`;
			try {
				const provisioned = await provisionSameOriginAnonStation({
					providerId: anon.providerId,
					stationId,
					origin: requestOrigin(req),
					basePath: "/HoBo",
				});
				json(res, 200, {
					ok: true,
					stationId: provisioned.stationId,
					stationUrl: provisioned.endpointUrl,
					endpointUrl: provisioned.endpointUrl,
					claimUrl: provisioned.claimUrl,
					expiresAt: provisioned.expiresAt,
					anonymous: true,
					temporary: true,
					hostKind: provisioned.hostKind,
					providerId: provisioned.providerId,
				});
			} catch (error) {
				json(res, 502, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				});
			}
			return;
		}

		if (cf === "station" && req.method === "POST") {
			// SAFETY: assertion required at this I/O boundary.
			const body = await readJsonBody(req);
			const requestedStationId = jsonStringField(body, "stationId");
			const stationId =
				requestedStationId && requestedStationId.length > 0
					? requestedStationId.slice(0, 128)
					: `station:anon:${crypto.randomUUID()}`;
			try {
				const provisioned = await provisionTemporaryEnvironmentStation({
					stationId,
				});
				json(res, 200, {
					ok: true,
					stationId: provisioned.stationId,
					scriptName: provisioned.scriptName,
					stationUrl: provisioned.stationUrl,
					claimUrl: provisioned.claimUrl,
					expiresAt: provisioned.expiresAt,
					anonymous: true,
					temporary: true,
					providerId: provisioned.providerId,
				});
			} catch (error) {
				json(res, 502, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					remediation:
						"Same-origin Temporary Accounts provision failed. Confirm network access to api.cloudflare.com.",
				});
			}
			return;
		}

		if (
			lakebed === "health" &&
			(req.method === "GET" || req.method === "HEAD")
		) {
			json(res, 200, {
				ok: true,
				apiVersion: TEMP_API_VERSION,
				provider: "lakebed",
				anonymous: true,
				temporary: true,
				mock: process.env.HOBO_LAKEBED_TEMP_MOCK === "1",
			});
			return;
		}

		if (lakebed === "station" && req.method === "POST") {
			// SAFETY: assertion required at this I/O boundary.
			const body = await readJsonBody(req);
			const requestedStationId = jsonStringField(body, "stationId");
			const stationId =
				requestedStationId && requestedStationId.length > 0
					? requestedStationId.slice(0, 128)
					: `station:lakebed:${crypto.randomUUID()}`;
			try {
				const provisioned = await provisionLakebedTemporaryEnvironmentStation({
					stationId,
					transport: lakebedTempTransport(),
				});
				json(res, 200, {
					ok: true,
					stationId: provisioned.stationId,
					stationUrl: provisioned.stationUrl,
					claimUrl: provisioned.claimUrl,
					expiresAt: provisioned.expiresAt,
					anonymous: true,
					temporary: true,
					providerId: "lakebed",
				});
			} catch (error) {
				json(res, 502, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					remediation:
						"Lakebed anonymous deploy failed. Install lakebed CLI or set HOBO_LAKEBED_TEMP_MOCK=1 for replay. Never use LAKEBED_TOKEN on Examples path.",
				});
			}
			return;
		}

		if (
			providerTemp?.kind === "catalog" &&
			(req.method === "GET" || req.method === "HEAD")
		) {
			json(res, 200, {
				ok: true,
				apiVersion: TEMP_API_VERSION,
				service: "hobo-provider-temp-api",
				providers: [...PROVIDER_TEMP_IDS],
				sameOrigin: true,
				netlifyMock: process.env.HOBO_NETLIFY_TEMP_MOCK === "1",
			});
			return;
		}

		if (
			providerTemp?.kind === "health" &&
			(req.method === "GET" || req.method === "HEAD")
		) {
			json(res, 200, {
				ok: true,
				apiVersion: TEMP_API_VERSION,
				provider: providerTemp.providerId,
				anonymous: true,
				temporary: true,
				mock:
					providerTemp.providerId === "netlify"
						? process.env.HOBO_NETLIFY_TEMP_MOCK === "1"
						: false,
				sameOriginHost: ["browser-wasm", "webernetes"].includes(
					providerTemp.providerId,
				),
			});
			return;
		}

		if (providerTemp?.kind === "station" && req.method === "POST") {
			// SAFETY: assertion required at this I/O boundary.
			const body = await readJsonBody(req);
			const requestedStationId = jsonStringField(body, "stationId");
			const stationId =
				requestedStationId && requestedStationId.length > 0
					? requestedStationId.slice(0, 128)
					: `station:${providerTemp.providerId}:${crypto.randomUUID()}`;
			try {
				const provisioned = await provisionProviderTemp(
					providerTemp.providerId,
					stationId,
					requestOrigin(req),
				);
				json(res, 200, {
					ok: true,
					apiVersion: TEMP_API_VERSION,
					stationId: provisioned.stationId,
					stationUrl: provisioned.stationUrl,
					claimUrl: provisioned.claimUrl,
					expiresAt: provisioned.expiresAt,
					anonymous: true,
					temporary: true,
					providerId: provisioned.providerId,
				});
			} catch (error) {
				json(res, 502, {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
					remediation:
						providerTemp.providerId === "netlify"
							? "Netlify anonymous deploy failed. Set HOBO_NETLIFY_TEMP_MOCK=1 for replay, or install netlify-cli (`netlify deploy --allow-anonymous`). Never NETLIFY_AUTH_TOKEN on Examples path."
							: `Temporary/agent provision failed for ${providerTemp.providerId}. Restart \`pnpm --filter @hobo/site run dev\` with current tree. No permanent API tokens.`,
				});
			}
			return;
		}

		json(res, 404, { ok: false, error: "not-found" });
	};
}

export function temporaryStationMiddleware(): Connect.NextHandleFunction {
	const handle = temporaryStationRequestHandler();
	return (req, res, next) => {
		void Promise.resolve()
			.then(() => handle(req, res, next))
			.catch(() => {
				if (!res.headersSent)
					json(res, 400, { ok: false, error: "invalid-temporary-request" });
				else res.destroy();
			});
	};
}

export function temporaryStationApiPlugin(): Plugin {
	const attach = (server: { middlewares: Connect.Server }) => {
		server.middlewares.use(temporaryStationMiddleware());
	};
	return {
		name: "hobo-temporary-station-api",
		configureServer: attach,
		configurePreviewServer: attach,
	};
}
