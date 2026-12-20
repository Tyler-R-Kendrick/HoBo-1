export type ArtifactMetadata = Readonly<{
	durationMs?: number;
	tag?: string;
}>;

export type StoredArtifact = Readonly<{
	body: Uint8Array;
	durationMs?: number;
	tag?: string;
}>;

export type ArtifactBackendStatus = Readonly<{
	id: string;
	priority: number;
	healthy: boolean;
	failures: number;
	hits: number;
	writes: number;
}>;

export interface ArtifactCacheBackend {
	readonly id: string;
	readonly priority: number;
	healthy(): Promise<boolean>;
	get(team: string, hash: string): Promise<StoredArtifact | undefined>;
	head(team: string, hash: string): Promise<boolean>;
	put(
		team: string,
		hash: string,
		body: Uint8Array,
		meta?: ArtifactMetadata,
	): Promise<void>;
}

export type ArtifactRouterStatusSummary = Readonly<{
	enabled: boolean;
	primary?: string;
	backends: readonly ArtifactBackendStatus[];
}>;

export type ArtifactStatusPayload = Readonly<{
	status: "enabled" | "disabled";
	primary?: string;
	backends: readonly ArtifactBackendStatus[];
}>;

export type ArtifactCacheRouterOptions = Readonly<{
	onReplicationError?: (backendId: string, error: Error) => void;
	waitUntil?: (task: Promise<void>) => void;
}>;

export type ArtifactCacheRouter = Readonly<{
	selectPrimary(): Promise<ArtifactCacheBackend | undefined>;
	head(team: string, hash: string): Promise<boolean>;
	get(team: string, hash: string): Promise<StoredArtifact | undefined>;
	put(
		team: string,
		hash: string,
		body: Uint8Array,
		meta?: ArtifactMetadata,
	): Promise<Readonly<{ primaryId: string; replicatedTo: readonly string[] }>>;
	syncMissing(team: string, hashes: readonly string[]): Promise<number>;
	status(): Promise<ArtifactRouterStatusSummary>;
}>;

export type ArtifactBearerVerifier = (token: string) => Promise<boolean>;

export type ArtifactCacheHandlerOptions = Readonly<{
	router?: ArtifactCacheRouter;
	backends?: readonly ArtifactCacheBackend[];
	verifyBearer: ArtifactBearerVerifier;
	routerOptions?: ArtifactCacheRouterOptions;
}>;

export type HttpArtifactBackendOptions = Readonly<{
	id: string;
	priority: number;
	baseUrl: string;
	token?: string;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}>;

const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/u;
const SAFE_HASH = /^[A-Za-z0-9._-]{4,128}$/u;

function compositeKey(team: string, hash: string): string {
	return `${team}:${hash}`;
}

function parseDurationHeader(raw: string | null): number | undefined {
	if (!raw) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function buildMetadata(
	durationMs: number | undefined,
	tag: string | undefined,
): ArtifactMetadata {
	const hasDuration = durationMs !== undefined;
	const hasTag = tag !== undefined && tag.length > 0;
	if (hasDuration && hasTag) return { durationMs, tag };
	if (hasDuration) return { durationMs };
	if (hasTag) return { tag };
	return {};
}

function buildStoredArtifact(
	body: Uint8Array,
	durationMs: number | undefined,
	tag: string | undefined,
): StoredArtifact {
	const hasDuration = durationMs !== undefined;
	const hasTag = tag !== undefined && tag.length > 0;
	if (hasDuration && hasTag) return { body, durationMs, tag };
	if (hasDuration) return { body, durationMs };
	if (hasTag) return { body, tag };
	return { body };
}

export function createMemoryArtifactBackend(
	id: string,
	priority: number,
): ArtifactCacheBackend & {
	setHealthy(value: boolean): void;
	entries(): Map<string, StoredArtifact>;
} {
	const store = new Map<string, StoredArtifact>();
	let isHealthy = true;
	return {
		id,
		priority,
		setHealthy(value: boolean) {
			isHealthy = value;
		},
		entries() {
			return store;
		},
		async healthy() {
			return isHealthy;
		},
		async head(team: string, hash: string) {
			if (!isHealthy) throw new Error(`backend ${id} unavailable`);
			return store.has(compositeKey(team, hash));
		},
		async get(team: string, hash: string) {
			if (!isHealthy) throw new Error(`backend ${id} unavailable`);
			return store.get(compositeKey(team, hash));
		},
		async put(
			team: string,
			hash: string,
			body: Uint8Array,
			meta?: ArtifactMetadata,
		) {
			if (!isHealthy) throw new Error(`backend ${id} unavailable`);
			store.set(
				compositeKey(team, hash),
				buildStoredArtifact(new Uint8Array(body), meta?.durationMs, meta?.tag),
			);
		},
	};
}

export function createHttpArtifactBackend(
	options: HttpArtifactBackendOptions,
): ArtifactCacheBackend {
	const send = options.fetchImpl ?? fetch;
	const timeoutMs = options.timeoutMs ?? 5000;
	const root = options.baseUrl.replace(/\/+$/u, "");
	const authHeaders = (extra: readonly [string, string][] = []): Headers => {
		const headers = new Headers([...extra]);
		if (options.token) headers.set("authorization", `Bearer ${options.token}`);
		return headers;
	};
	const endpoint = (team: string, hash: string): string => {
		const url = new URL(`${root}/v8/artifacts/${encodeURIComponent(hash)}`);
		if (team) url.searchParams.set("teamId", team);
		return url.href;
	};
	return {
		id: options.id,
		priority: options.priority,
		async healthy() {
			try {
				const response = await send(`${root}/v8/artifacts/status`, {
					headers: authHeaders(),
					signal: AbortSignal.timeout(timeoutMs),
				});
				return response.ok;
			} catch {
				return false;
			}
		},
		async head(team: string, hash: string) {
			const response = await send(endpoint(team, hash), {
				method: "HEAD",
				headers: authHeaders(),
				signal: AbortSignal.timeout(timeoutMs),
			});
			return response.ok;
		},
		async get(team: string, hash: string) {
			const response = await send(endpoint(team, hash), {
				method: "GET",
				headers: authHeaders(),
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (response.status === 404) return undefined;
			if (!response.ok) {
				throw new Error(
					`http artifact backend ${options.id} read ${response.status}`,
				);
			}
			const buffer = await response.arrayBuffer();
			const durationMs = parseDurationHeader(
				response.headers.get("x-artifact-duration"),
			);
			const tag = response.headers.get("x-artifact-tag") ?? undefined;
			return buildStoredArtifact(new Uint8Array(buffer), durationMs, tag);
		},
		async put(
			team: string,
			hash: string,
			body: Uint8Array,
			meta?: ArtifactMetadata,
		) {
			const extra: [string, string][] = [
				["content-type", "application/octet-stream"],
			];
			if (meta?.durationMs !== undefined) {
				extra.push(["x-artifact-duration", String(meta.durationMs)]);
			}
			if (meta?.tag) {
				extra.push(["x-artifact-tag", meta.tag]);
			}
			const response = await send(endpoint(team, hash), {
				method: "PUT",
				headers: authHeaders(extra),
				body: new Blob([new Uint8Array(body)]),
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!response.ok) {
				throw new Error(
					`http artifact backend ${options.id} write ${response.status}`,
				);
			}
		},
	};
}

export function createArtifactCacheRouter(
	backends: readonly ArtifactCacheBackend[],
	options: ArtifactCacheRouterOptions = {},
): ArtifactCacheRouter {
	const sorted = [...backends].sort((a, b) => a.priority - b.priority);
	const stats = new Map<
		string,
		{ healthy: boolean; failures: number; hits: number; writes: number }
	>(
		sorted.map((backend) => [
			backend.id,
			{ healthy: true, failures: 0, hits: 0, writes: 0 },
		]),
	);
	const schedule = (task: Promise<void>) => {
		if (options.waitUntil) options.waitUntil(task);
		else void task;
	};
	const recordFailure = (backendId: string, error: Error) => {
		const entry = stats.get(backendId);
		if (entry) {
			entry.failures += 1;
			entry.healthy = false;
		}
		options.onReplicationError?.(backendId, error);
	};
	const orderedHealthy = async (): Promise<ArtifactCacheBackend[]> => {
		const checks = await Promise.all(
			sorted.map(async (backend) => {
				const ok = await backend.healthy().catch(() => false);
				const entry = stats.get(backend.id);
				if (entry) entry.healthy = ok;
				return ok ? backend : undefined;
			}),
		);
		return checks.filter(
			(backend): backend is ArtifactCacheBackend => backend !== undefined,
		);
	};

	return {
		async selectPrimary() {
			const healthy = await orderedHealthy();
			return healthy[0];
		},
		async head(team: string, hash: string) {
			const healthy = await orderedHealthy();
			for (const backend of healthy) {
				try {
					if (await backend.head(team, hash)) {
						const entry = stats.get(backend.id);
						if (entry) entry.hits += 1;
						return true;
					}
				} catch (error) {
					recordFailure(
						backend.id,
						error instanceof Error ? error : new Error(String(error)),
					);
				}
			}
			return false;
		},
		async get(team: string, hash: string) {
			const healthy = await orderedHealthy();
			const primary = healthy[0];
			for (const backend of healthy) {
				try {
					const found = await backend.get(team, hash);
					if (!found) continue;
					const entry = stats.get(backend.id);
					if (entry) entry.hits += 1;
					if (primary && backend.id !== primary.id) {
						const meta = buildMetadata(found.durationMs, found.tag);
						schedule(
							primary
								.put(team, hash, found.body, meta)
								.then(() => {
									const primaryStats = stats.get(primary.id);
									if (primaryStats) primaryStats.writes += 1;
								})
								.catch((error) => {
									recordFailure(
										primary.id,
										error instanceof Error ? error : new Error(String(error)),
									);
								}),
						);
					}
					return found;
				} catch (error) {
					recordFailure(
						backend.id,
						error instanceof Error ? error : new Error(String(error)),
					);
				}
			}
			return undefined;
		},
		async put(
			team: string,
			hash: string,
			body: Uint8Array,
			meta?: ArtifactMetadata,
		) {
			const healthy = await orderedHealthy();
			if (healthy.length === 0) {
				throw new Error("no healthy artifact cache backend available");
			}
			let writtenPrimary: ArtifactCacheBackend | undefined;
			for (const candidate of healthy) {
				try {
					await candidate.put(team, hash, body, meta);
					writtenPrimary = candidate;
					const entry = stats.get(candidate.id);
					if (entry) entry.writes += 1;
					break;
				} catch (error) {
					recordFailure(
						candidate.id,
						error instanceof Error ? error : new Error(String(error)),
					);
				}
			}
			if (!writtenPrimary) {
				throw new Error("all healthy artifact cache backends rejected write");
			}
			const secondaries = healthy.filter(
				(backend) => backend.id !== writtenPrimary.id,
			);
			const replicatedTo = secondaries.map((backend) => backend.id);
			if (secondaries.length > 0) {
				const copy = new Uint8Array(body);
				schedule(
					Promise.allSettled(
						secondaries.map(async (secondary) => {
							try {
								await secondary.put(team, hash, copy, meta);
								const entry = stats.get(secondary.id);
								if (entry) entry.writes += 1;
							} catch (error) {
								recordFailure(
									secondary.id,
									error instanceof Error ? error : new Error(String(error)),
								);
							}
						}),
					).then(() => undefined),
				);
			}
			return { primaryId: writtenPrimary.id, replicatedTo };
		},
		async syncMissing(team: string, hashes: readonly string[]) {
			const healthy = await orderedHealthy();
			if (healthy.length < 2) return 0;
			const primary = healthy[0];
			if (!primary) return 0;
			const secondaries = healthy.slice(1);
			let synced = 0;
			for (const hash of hashes) {
				const artifact = await primary.get(team, hash).catch(() => undefined);
				if (!artifact) continue;
				const meta = buildMetadata(artifact.durationMs, artifact.tag);
				await Promise.allSettled(
					secondaries.map(async (secondary) => {
						const exists = await secondary.head(team, hash).catch(() => false);
						if (exists) return;
						await secondary.put(team, hash, artifact.body, meta);
						synced += 1;
					}),
				);
			}
			return synced;
		},
		async status() {
			const healthy = await orderedHealthy();
			const primary = healthy[0];
			const backends = sorted.map((backend) => {
				const entry = stats.get(backend.id);
				return {
					id: backend.id,
					priority: backend.priority,
					healthy: entry?.healthy ?? false,
					failures: entry?.failures ?? 0,
					hits: entry?.hits ?? 0,
					writes: entry?.writes ?? 0,
				};
			});
			const summary: ArtifactRouterStatusSummary = primary
				? { enabled: true, primary: primary.id, backends }
				: { enabled: healthy.length > 0, backends };
			return summary;
		},
	};
}

function bearerToken(request: Request): string | undefined {
	const header = request.headers.get("authorization");
	if (!header) return undefined;
	const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
	const token = match?.[1]?.trim();
	return token && token.length > 0 ? token : undefined;
}

export function createArtifactCacheHandler(
	options: ArtifactCacheHandlerOptions,
): (request: Request) => Promise<Response> {
	const router =
		options.router ??
		(options.backends && options.backends.length > 0
			? createArtifactCacheRouter(options.backends, options.routerOptions)
			: undefined);
	return async (request: Request): Promise<Response> => {
		if (!router) {
			return Response.json(
				{ error: "artifact cache unconfigured" },
				{ status: 503 },
			);
		}
		const token = bearerToken(request);
		if (!token) {
			return Response.json({ error: "unauthorized" }, { status: 401 });
		}
		let valid = false;
		try {
			valid = await options.verifyBearer(token);
		} catch {
			valid = false;
		}
		if (!valid) {
			return Response.json({ error: "unauthorized" }, { status: 401 });
		}
		const url = new URL(request.url);
		const pathname = url.pathname;
		if (request.method === "GET" && pathname === "/v8/artifacts/status") {
			const status = await router.status();
			const statusText = status.enabled ? "enabled" : "disabled";
			const payload: ArtifactStatusPayload = status.primary
				? {
						status: statusText,
						primary: status.primary,
						backends: status.backends,
					}
				: {
						status: statusText,
						backends: status.backends,
					};
			return Response.json(payload, { status: status.enabled ? 200 : 503 });
		}
		if (request.method === "POST" && pathname === "/v8/artifacts/events") {
			return Response.json({}, { status: 200 });
		}
		const prefix = "/v8/artifacts/";
		if (!pathname.startsWith(prefix)) {
			return Response.json({ error: "not found" }, { status: 404 });
		}
		const rawHash = decodeURIComponent(pathname.slice(prefix.length));
		if (!SAFE_HASH.test(rawHash)) {
			return Response.json({ error: "invalid artifact hash" }, { status: 400 });
		}
		const rawTeam =
			url.searchParams.get("teamId") ??
			url.searchParams.get("slug") ??
			"default";
		if (!SAFE_SEGMENT.test(rawTeam)) {
			return Response.json({ error: "invalid team" }, { status: 400 });
		}
		if (request.method === "HEAD") {
			const present = await router.head(rawTeam, rawHash);
			return new Response(null, { status: present ? 200 : 404 });
		}
		if (request.method === "GET") {
			const artifact = await router.get(rawTeam, rawHash);
			if (!artifact) return new Response(null, { status: 404 });
			const headers = new Headers({
				"content-type": "application/octet-stream",
				"content-length": String(artifact.body.byteLength),
			});
			if (artifact.durationMs !== undefined) {
				headers.set("x-artifact-duration", String(artifact.durationMs));
			}
			if (artifact.tag) {
				headers.set("x-artifact-tag", artifact.tag);
			}
			return new Response(new Uint8Array(artifact.body), {
				status: 200,
				headers,
			});
		}
		if (request.method === "PUT") {
			const buffer = await request.arrayBuffer();
			const durationMs = parseDurationHeader(
				request.headers.get("x-artifact-duration"),
			);
			const tag = request.headers.get("x-artifact-tag") ?? undefined;
			const meta = buildMetadata(durationMs, tag);
			try {
				await router.put(rawTeam, rawHash, new Uint8Array(buffer), meta);
			} catch {
				return Response.json(
					{ error: "artifact cache unavailable" },
					{ status: 503 },
				);
			}
			return Response.json(
				{ urls: [`${url.origin}/v8/artifacts/${encodeURIComponent(rawHash)}`] },
				{ status: 200 },
			);
		}
		return Response.json({ error: "method not allowed" }, { status: 405 });
	};
}
