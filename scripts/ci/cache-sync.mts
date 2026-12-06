import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export type CacheTierKind = "host-shared" | "relay-remote" | "actions";

export type CacheTierSelection = Readonly<{
	tier: CacheTierKind;
	api: string;
}>;

export type SyncTurboArtifactsOptions = Readonly<{
	cacheDir: string;
	api: string;
	token: string;
	team: string;
	fetchImpl?: typeof fetch;
	concurrency?: number;
	maxEntries?: number;
}>;

export type SyncTurboArtifactsResult = Readonly<{
	uploaded: number;
	skipped: number;
	failed: number;
}>;

const SAFE_HTTPS_URL = /^https:\/\/[A-Za-z0-9._:/-]+$/u;
const ARTIFACT_SUFFIX = ".tar.zst";

export function selectBestCacheTier(
	input: Readonly<{
		sharedHostDir?: string | undefined;
		remoteApi?: string | undefined;
		remoteHealthy?: boolean | undefined;
		fallback: "actions";
	}>,
): CacheTierSelection {
	const shared = input.sharedHostDir?.trim() ?? "";
	if (shared.length > 0) {
		return { tier: "host-shared", api: "" };
	}
	const api = input.remoteApi?.trim() ?? "";
	if (SAFE_HTTPS_URL.test(api) && input.remoteHealthy !== false) {
		return { tier: "relay-remote", api };
	}
	return { tier: input.fallback, api: "" };
}

export function warmCacheCompletionBonus(
	pool: Readonly<{
		hasSharedHostCache?: boolean;
		hasWarmRemoteCache?: boolean;
	}>,
	baseSeconds: number,
): number {
	if (!Number.isFinite(baseSeconds) || baseSeconds <= 0) return 0;
	if (pool.hasSharedHostCache) {
		return Math.max(1, Math.round(baseSeconds * 0.65));
	}
	if (pool.hasWarmRemoteCache) {
		return Math.max(1, Math.round(baseSeconds * 0.8));
	}
	return Math.round(baseSeconds);
}

function readDurationMs(metaPath: string): number | undefined {
	try {
		const raw = JSON.parse(readFileSync(metaPath, "utf8"));
		if (
			typeof raw === "object" &&
			raw !== null &&
			"duration" in raw &&
			typeof raw.duration === "number" &&
			Number.isFinite(raw.duration) &&
			raw.duration >= 0
		) {
			return raw.duration;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

export async function syncTurboArtifacts(
	options: SyncTurboArtifactsOptions,
): Promise<SyncTurboArtifactsResult> {
	if (!existsSync(options.cacheDir)) {
		return { uploaded: 0, skipped: 0, failed: 0 };
	}
	const entries = readdirSync(options.cacheDir)
		.filter((name) => name.endsWith(ARTIFACT_SUFFIX))
		.slice(0, options.maxEntries ?? 128);
	if (
		!SAFE_HTTPS_URL.test(options.api) ||
		!options.token.trim() ||
		!options.team.trim()
	) {
		return { uploaded: 0, skipped: entries.length, failed: 0 };
	}
	const send = options.fetchImpl ?? fetch;
	const base = options.api.replace(/\/+$/u, "");
	const workerCount = Math.max(1, Math.min(8, options.concurrency ?? 4));
	let cursor = 0;
	let uploaded = 0;
	let skipped = 0;
	let failed = 0;

	async function worker(): Promise<void> {
		while (cursor < entries.length) {
			const name = entries[cursor];
			cursor += 1;
			if (!name) continue;
			const hash = name.slice(0, -ARTIFACT_SUFFIX.length);
			if (!/^[A-Za-z0-9._-]{4,128}$/u.test(hash)) {
				skipped += 1;
				continue;
			}
			const url = new URL(`${base}/v8/artifacts/${encodeURIComponent(hash)}`);
			url.searchParams.set("teamId", options.team);
			try {
				const head = await send(url.href, {
					method: "HEAD",
					headers: { authorization: `Bearer ${options.token}` },
					signal: AbortSignal.timeout(5000),
				});
				if (head.ok) {
					skipped += 1;
					continue;
				}
				const payload = readFileSync(join(options.cacheDir, name));
				const duration = readDurationMs(
					join(options.cacheDir, `${hash}-meta.json`),
				);
				const headers: Record<string, string> = {
					authorization: `Bearer ${options.token}`,
					"content-type": "application/octet-stream",
				};
				if (duration !== undefined) {
					headers["x-artifact-duration"] = String(duration);
				}
				const put = await send(url.href, {
					method: "PUT",
					headers,
					body: new Uint8Array(payload),
					signal: AbortSignal.timeout(10000),
				});
				if (put.ok) uploaded += 1;
				else failed += 1;
			} catch {
				failed += 1;
			}
		}
	}

	await Promise.all(
		Array.from({ length: Math.min(workerCount, entries.length) }, () =>
			worker(),
		),
	);
	return { uploaded, skipped, failed };
}

function readFlag(argv: readonly string[], name: string): string | undefined {
	const prefix = `${name}=`;
	const inline = argv.find((arg) => arg.startsWith(prefix));
	if (inline !== undefined) return inline.slice(prefix.length).trim();
	const index = argv.indexOf(name);
	if (index >= 0 && index + 1 < argv.length) {
		return argv[index + 1]?.trim();
	}
	return undefined;
}

async function runCli(argv: readonly string[]): Promise<void> {
	if (argv.includes("--sync")) {
		const cacheDir =
			readFlag(argv, "--cache-dir") ||
			process.env.TURBO_CACHE_DIR?.trim() ||
			join(process.cwd(), ".turbo", "cache");
		const api = readFlag(argv, "--api") || process.env.TURBO_API?.trim() || "";
		const team =
			readFlag(argv, "--team") || process.env.TURBO_TEAM?.trim() || "";
		const token = argv.includes("--token-stdin")
			? readFileSync(0, "utf8").trim()
			: "";
		const result = await syncTurboArtifacts({ cacheDir, api, token, team });
		console.log(
			`cache-sync: uploaded=${result.uploaded} skipped=${result.skipped} failed=${result.failed}`,
		);
		return;
	}
	const selection = selectBestCacheTier({
		sharedHostDir: process.env.HOBO_CI_PNPM_STORE_DIR,
		remoteApi: process.env.TURBO_API,
		fallback: "actions",
	});
	console.log(JSON.stringify(selection));
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	await runCli(process.argv.slice(2));
}
