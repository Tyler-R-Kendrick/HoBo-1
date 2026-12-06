import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
	selectBestCacheTier,
	syncTurboArtifacts,
	warmCacheCompletionBonus,
} from "../ci/cache-sync.mts";

describe("cache-sync", () => {
	const dirs: string[] = [];
	after(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("selects host-shared first, healthy relay-remote second, and actions fallback", () => {
		assert.deepEqual(
			selectBestCacheTier({
				sharedHostDir: "/pnpm-store/hobo-turbo-cache",
				remoteApi: "https://relay.example.com",
				remoteHealthy: true,
				fallback: "actions",
			}),
			{ tier: "host-shared", api: "" },
		);
		assert.deepEqual(
			selectBestCacheTier({
				remoteApi: "https://relay.example.com",
				remoteHealthy: true,
				fallback: "actions",
			}),
			{ tier: "relay-remote", api: "https://relay.example.com" },
		);
		assert.deepEqual(
			selectBestCacheTier({
				remoteApi: "https://relay.example.com",
				remoteHealthy: false,
				fallback: "actions",
			}),
			{ tier: "actions", api: "" },
		);
		assert.deepEqual(
			selectBestCacheTier({
				remoteApi: "http://insecure.example.com",
				fallback: "actions",
			}),
			{ tier: "actions", api: "" },
		);
	});

	it("applies bounded completion bonuses for warm host and remote caches", () => {
		assert.equal(
			warmCacheCompletionBonus({ hasSharedHostCache: true }, 100),
			65,
		);
		assert.equal(
			warmCacheCompletionBonus({ hasWarmRemoteCache: true }, 100),
			80,
		);
		assert.equal(warmCacheCompletionBonus({}, 100), 100);
		assert.equal(warmCacheCompletionBonus({ hasSharedHostCache: true }, 0), 0);
	});

	it("uploads only artifacts missing remotely and preserves metadata", async () => {
		const root = mkdtempSync(join(tmpdir(), "hobo-cache-sync-"));
		dirs.push(root);
		const cacheDir = join(root, ".turbo", "cache");
		mkdirSync(cacheDir, { recursive: true });
		writeFileSync(join(cacheDir, "existinghash.tar.zst"), "old");
		writeFileSync(join(cacheDir, "newhash1234.tar.zst"), "fresh-archive");
		writeFileSync(
			join(cacheDir, "newhash1234-meta.json"),
			JSON.stringify({ duration: 350 }),
		);

		const puts: Array<{ url: string; duration: string | null; body: string }> =
			[];
		const fetchImpl: typeof fetch = async (input, init) => {
			const url =
				input instanceof Request
					? input.url
					: input instanceof URL
						? input.href
						: input;
			if (init?.method === "HEAD") {
				return new Response(null, {
					status: url.includes("existinghash") ? 200 : 404,
				});
			}
			const headers = new Headers(init?.headers);
			const raw = await new Response(init?.body).text();
			puts.push({
				url,
				duration: headers.get("x-artifact-duration"),
				body: raw,
			});
			return new Response(JSON.stringify({ urls: [url] }), { status: 200 });
		};

		const result = await syncTurboArtifacts({
			cacheDir,
			api: "https://cache.example.com",
			token: "tok",
			team: "Hobo-Labs",
			fetchImpl,
		});
		assert.deepEqual(result, { uploaded: 1, skipped: 1, failed: 0 });
		assert.equal(puts.length, 1);
		assert.equal(
			puts[0]?.url,
			"https://cache.example.com/v8/artifacts/newhash1234?teamId=Hobo-Labs",
		);
		assert.equal(puts[0]?.duration, "350");
		assert.equal(puts[0]?.body, "fresh-archive");
	});

	it("imports node builtins only, so it runs before install", () => {
		const source = readFileSync("scripts/ci/cache-sync.mts", "utf8");
		const specifiers = [...source.matchAll(/from "([^"]+)"/gu)].map(
			(match) => match[1],
		);
		assert.ok(specifiers.length > 0);
		for (const specifier of specifiers) {
			assert.match(specifier ?? "", /^node:/u);
		}
	});
});
