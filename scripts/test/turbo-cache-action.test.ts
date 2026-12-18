import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	TURBO_CACHE_API_PATTERN,
	TurboCacheSchema,
} from "../../packages/internal/providers/ci/gh-actions/src/project-schema.ts";
import { testRunner } from "./support/test-runner.ts";

const { afterAll, describe, it } = await testRunner();

const ACTION = readFileSync(
	new URL("../../.github/actions/turbo-cache/action.yml", import.meta.url),
	"utf8",
);

function configureScript(): string {
	const lines = ACTION.split("\n");
	const start = lines.findIndex((line) => /^\s+run: \|$/.test(line));
	assert.ok(start >= 0, "configure step has a run block");
	const body: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.trim() && !line.startsWith("        ")) break;
		body.push(line.slice(8));
	}
	return body.join("\n");
}

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

type TurboCacheConfig = Readonly<{ api: string; auth?: string }>;

const committing = (turboCache: TurboCacheConfig) =>
	JSON.stringify({ turboCache });

function configuredCheckout(env: Record<string, string>, configText?: string) {
	const root = mkdtempSync(join(tmpdir(), "turbo-cache-action-"));
	roots.push(root);
	const githubEnv = join(root, "github-env");
	writeFileSync(githubEnv, "");
	const store = join(root, "store");
	const checkout = join(root, "checkout");
	mkdirSync(join(checkout, ".hobo"), { recursive: true });
	if (configText !== undefined)
		writeFileSync(join(checkout, ".hobo/ci.json"), configText);
	return {
		options: {
			cwd: checkout,
			env: {
				PATH: process.env.PATH ?? "",
				GITHUB_ENV: githubEnv,
				HOBO_CI_PNPM_STORE_MOUNTED: "1",
				npm_config_store_dir: store,
				INPUT_TOKEN: "",
				INPUT_TEAM: "",
				INPUT_SHARED_RUN: "false",
				REMOTE_MODE: "remote:rw",
				...env,
			},
		},
		result: () => ({
			exported: readFileSync(githubEnv, "utf8").split("\n").filter(Boolean),
			shared: join(store, "hobo-turbo-cache"),
		}),
	};
}

function configure(env: Record<string, string>, configText?: string) {
	const { options, result } = configuredCheckout(env, configText);
	execFileSync("bash", ["-c", configureScript()], {
		...options,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return result();
}

async function configureAsync(
	env: Record<string, string>,
	configText?: string,
) {
	const { options, result } = configuredCheckout(env, configText);
	const { stdout } = await promisify(execFile)(
		"bash",
		["-c", configureScript()],
		options,
	);
	return { ...result(), stdout };
}

type IdTokenRequest = Readonly<{
	audience: string | null;
	headers: IncomingHttpHeaders;
}>;

async function withIdTokenIssuer<T>(
	reply: Readonly<{ status: number; body: string }>,
	use: (requestUrl: string, requests: readonly IdTokenRequest[]) => Promise<T>,
): Promise<T> {
	const requests: IdTokenRequest[] = [];
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		requests.push({
			audience: url.searchParams.get("audience"),
			headers: request.headers,
		});
		response.writeHead(reply.status, { "content-type": "application/json" });
		response.end(reply.body);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	try {
		return await use(
			`http://127.0.0.1:${port}/token?api-version=2.0`,
			requests,
		);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

const remoteSettings = (exported: readonly string[]) =>
	exported.filter((line) => /^TURBO_(?:TOKEN|TEAM|API)=/u.test(line));

const CACHE_API = "https://turbo-cache.example.internal:3000";
const ID_TOKEN =
	"eyJhbGciOiJSUzI1NiJ9.eyJyZXBvc2l0b3J5IjoiSG9iby1MYWJzL0hvQm8ifQ.c2ln";

describe("turbo-cache action on the box", () => {
	it("decides same-repository by head repo name, which a deleted fork lacks", () => {
		assert.match(
			ACTION,
			/SAME_REPO: \$\{\{ github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.head\.repo\.full_name == github\.repository \}\}/,
		);
	});

	it("gives same-repository jobs the shared host cache", () => {
		const { exported, shared } = configure({ SAME_REPO: "true" });
		assert.deepEqual(exported, [
			`TURBO_CACHE_DIR=${shared}`,
			"HOBO_TURBO_CACHE_SHARED=1",
			"TURBO_CACHE=local:rw",
		]);
		assert.ok(existsSync(shared));
	});

	it("marks hosted run-scoped caches for incremental saves", () => {
		const { exported } = configure({
			SAME_REPO: "true",
			HOBO_CI_PNPM_STORE_MOUNTED: "0",
			INPUT_SHARED_RUN: "true",
		});
		assert.deepEqual(exported, ["HOBO_TURBO_CACHE_RUN_SHARED=1"]);
	});

	it("shares the turbo cache through an ARC node's pnpm store", () => {
		const root = mkdtempSync(join(tmpdir(), "turbo-cache-arc-"));
		roots.push(root);
		const { exported } = configure({
			SAME_REPO: "true",
			HOBO_CI_PNPM_STORE_MOUNTED: "",
			npm_config_store_dir: "",
			HOBO_CI_PNPM_STORE_DIR: root,
		});
		assert.deepEqual(exported, [
			`TURBO_CACHE_DIR=${join(root, "hobo-turbo-cache")}`,
			"HOBO_TURBO_CACHE_SHARED=1",
			"TURBO_CACHE=local:rw",
		]);
	});

	it("keeps a pull request from another repository off the shared cache", () => {
		const { exported, shared } = configure({
			SAME_REPO: "false",
			REMOTE_MODE: "remote:ro",
		});
		assert.deepEqual(exported, []);
		assert.equal(existsSync(shared), false);
	});

	it("adds the remote cache beside the shared local cache", () => {
		const { exported } = configure({
			SAME_REPO: "true",
			INPUT_TOKEN: "token",
			INPUT_TEAM: "team",
		});
		assert.deepEqual(exported.slice(-3), [
			"TURBO_TOKEN=token",
			"TURBO_TEAM=team",
			"TURBO_CACHE=local:rw,remote:rw",
		]);
	});

	it("points Turbo at the fleet's own cache server when committed config names one", () => {
		const { exported } = configure(
			{ SAME_REPO: "true", INPUT_TOKEN: "token", INPUT_TEAM: "hobo" },
			committing({ api: "https://turbo-cache.example.internal:3000" }),
		);
		assert.deepEqual(exported.slice(-4), [
			"TURBO_TOKEN=token",
			"TURBO_TEAM=hobo",
			"TURBO_API=https://turbo-cache.example.internal:3000",
			"TURBO_CACHE=local:rw,remote:rw",
		]);
	});

	it("ignores a cache server address without a token and team", () => {
		const { exported } = configure(
			{ SAME_REPO: "true" },
			committing({ api: "https://turbo-cache.example.internal:3000" }),
		);
		assert.equal(
			exported.some((line) => line.startsWith("TURBO_API=")),
			false,
		);
	});

	it("uses Vercel's cache when the committed address is empty, missing or unreadable", () => {
		for (const configText of [
			committing({ api: "" }),
			"{}",
			"not json",
			undefined,
		]) {
			const { exported } = configure(
				{ SAME_REPO: "true", INPUT_TOKEN: "token", INPUT_TEAM: "hobo" },
				configText,
			);
			assert.deepEqual(
				exported.slice(-3),
				[
					"TURBO_TOKEN=token",
					"TURBO_TEAM=hobo",
					"TURBO_CACHE=local:rw,remote:rw",
				],
				String(configText),
			);
		}
	});

	it("holds the committed address to the same rule as the project schema", () => {
		assert.ok(
			ACTION.includes(
				`[[ "\${api}" =~ ${TURBO_CACHE_API_PATTERN.source.replaceAll("\\/", "/")} ]]`,
			),
		);
		for (const api of ["", "https://turbo-cache.example.internal:3000"])
			assert.equal(TurboCacheSchema.safeParse({ api }).success, true, api);
		for (const api of ["http://turbo.example", "https://ok.example/$(id)"])
			assert.equal(TurboCacheSchema.safeParse({ api }).success, false, api);
		assert.equal(
			TurboCacheSchema.safeParse({ api: "", extra: 1 }).success,
			false,
		);
	});

	it("matches the committed .hobo/ci.json, which omits turboCache when no server is configured", () => {
		const committed = JSON.parse(
			readFileSync(new URL("../../.hobo/ci.json", import.meta.url), "utf8"),
		);
		assert.equal(committed.turboCache, undefined);
	});

	it("signs in to the committed cache server with a GitHub OIDC token instead of a stored one", async () => {
		await withIdTokenIssuer(
			{ status: 200, body: JSON.stringify({ value: ID_TOKEN }) },
			async (requestUrl, requests) => {
				const { exported, stdout } = await configureAsync(
					{
						SAME_REPO: "true",
						INPUT_TOKEN: "stored-token",
						INPUT_TEAM: "stored-team",
						ACTIONS_ID_TOKEN_REQUEST_URL: requestUrl,
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
						GITHUB_REPOSITORY_OWNER: "Hobo-Labs",
					},
					committing({ api: CACHE_API, auth: "oidc" }),
				);
				assert.deepEqual(exported.slice(-4), [
					`TURBO_TOKEN=${ID_TOKEN}`,
					"TURBO_TEAM=Hobo-Labs",
					`TURBO_API=${CACHE_API}`,
					"TURBO_CACHE=local:rw,remote:rw",
				]);
				assert.equal(requests.length, 1);
				assert.equal(requests[0]?.audience, CACHE_API);
				assert.equal(
					requests[0]?.headers.authorization,
					"bearer request-token",
				);
				assert.ok(stdout.includes(`::add-mask::${ID_TOKEN}`));
				assert.equal(
					exported.some((line) => line.includes("stored-")),
					false,
				);
			},
		);
	});

	it("falls back to actions/cache when a job cannot mint an id token", () => {
		const { exported } = configure(
			{
				SAME_REPO: "true",
				INPUT_TOKEN: "stored-token",
				INPUT_TEAM: "stored-team",
				GITHUB_REPOSITORY_OWNER: "Hobo-Labs",
			},
			committing({ api: CACHE_API, auth: "oidc" }),
		);
		assert.deepEqual(remoteSettings(exported), []);
		assert.equal(exported.at(-1), "TURBO_CACHE=local:rw");
	});

	it("asks for no id token for a pull request from another repository", async () => {
		await withIdTokenIssuer(
			{ status: 200, body: JSON.stringify({ value: ID_TOKEN }) },
			async (requestUrl, requests) => {
				const { exported } = await configureAsync(
					{
						SAME_REPO: "false",
						ACTIONS_ID_TOKEN_REQUEST_URL: requestUrl,
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
						GITHUB_REPOSITORY_OWNER: "Hobo-Labs",
					},
					committing({ api: CACHE_API, auth: "oidc" }),
				);
				assert.deepEqual(exported, []);
				assert.equal(requests.length, 0);
			},
		);
	});

	it("asks for no id token while no cache server is committed", async () => {
		await withIdTokenIssuer(
			{ status: 200, body: JSON.stringify({ value: ID_TOKEN }) },
			async (requestUrl, requests) => {
				const { exported } = await configureAsync(
					{
						SAME_REPO: "true",
						ACTIONS_ID_TOKEN_REQUEST_URL: requestUrl,
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
						GITHUB_REPOSITORY_OWNER: "Hobo-Labs",
					},
					committing({ api: "", auth: "oidc" }),
				);
				assert.deepEqual(remoteSettings(exported), []);
				assert.equal(requests.length, 0);
			},
		);
	});

	it("falls back without an error when GitHub refuses or garbles the id token", async () => {
		for (const reply of [
			{ status: 500, body: "{}" },
			{ status: 200, body: JSON.stringify({ value: "bad\nTURBO_API=x" }) },
			{ status: 200, body: "not json" },
		])
			await withIdTokenIssuer(reply, async (requestUrl) => {
				const { exported } = await configureAsync(
					{
						SAME_REPO: "true",
						ACTIONS_ID_TOKEN_REQUEST_URL: requestUrl,
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
						GITHUB_REPOSITORY_OWNER: "Hobo-Labs",
					},
					committing({ api: CACHE_API, auth: "oidc" }),
				);
				assert.deepEqual(remoteSettings(exported), [], reply.body);
			});
	});

	it("accepts only token or oidc as the cache server's sign-in", () => {
		for (const auth of ["token", "oidc"])
			assert.equal(
				TurboCacheSchema.safeParse({ api: "", auth }).success,
				true,
				auth,
			);
		assert.equal(
			TurboCacheSchema.safeParse({ api: "", auth: "static" }).success,
			false,
		);
	});

	it("refuses a cache server address that is not a plain https URL", () => {
		for (const api of [
			"turbo-cache.example.internal",
			"http://turbo-cache.example.internal:3000",
			"file:///etc/passwd",
			"https://ok.example\nNODE_OPTIONS=--require=/tmp/x",
			"https://ok.example/$(id)",
		])
			assert.throws(
				() =>
					configure(
						{ SAME_REPO: "true", INPUT_TOKEN: "token", INPUT_TEAM: "hobo" },
						committing({ api }),
					),
				Error,
				api,
			);
	});

	it("restores hosted L1 caches even when remote Turbo caching is configured", () => {
		const restore = ACTION.match(
			/Restore prerequisite Turbo cache[\s\S]*?Restore Turbo local cache fallback/u,
		)?.[0];
		assert.ok(restore);
		assert.doesNotMatch(restore, /env\.TURBO_TOKEN == ''/u);
		assert.match(restore, /restore-keys:[\s\S]*inputs\.preferred-job/u);
		const fallback =
			/Restore Turbo local cache fallback\n\s+if: ([^\n]+)/u.exec(ACTION);
		assert.ok(fallback);
		assert.doesNotMatch(fallback[1] ?? "", /env\.TURBO_TOKEN/u);
	});

	it("avoids the unpublished whole-workspace archive on Fabric", () => {
		const fabric = readFileSync(".github/workflows/hobo-ci.yml", "utf8");
		assert.ok(!fabric.includes("main-build:"));
	});

	it("publishes a pricing suite archive only when Turbo produced new entries", () => {
		const pricing = readFileSync(".github/workflows/pricing-ci.yml", "utf8");
		assert.ok(pricing.includes('TURBO_RUN_SUMMARY: "true"'));
		assert.ok(pricing.includes("preferred-job: pricing-${{ matrix.suite }}"));
		assert.ok(pricing.includes("cache-name: pricing-${{ matrix.suite }}"));
		assert.match(
			pricing,
			/id: turbo-prune[\s\S]*?scripts\/ci\/turbo-cache-prune\.mts\s+- name: Save Turbo cache\s+if: .*steps\.turbo-prune\.outputs\.save == 'true'/u,
		);
	});

	it("takes no cache address from a repository variable at any call site", () => {
		const workflowDir = new URL("../../.github/workflows/", import.meta.url);
		const callers = readdirSync(workflowDir)
			.filter((name) => /\.ya?ml$/u.test(name))
			.filter((name) =>
				readFileSync(new URL(name, workflowDir), "utf8").includes(
					"/.github/actions/turbo-cache",
				),
			);
		assert.ok(callers.includes("release-hobo.yml"));
		assert.ok(callers.includes("pricing-ci.yml"));
		for (const name of callers)
			assert.doesNotMatch(
				readFileSync(new URL(name, workflowDir), "utf8"),
				/turbo-token:|turbo-api:|HOBO_CI_TURBO_API/u,
				name,
			);
		const hoboCi = readFileSync(
			"scripts/test/fixtures/legacy-hobo-fabric.yml",
			"utf8",
		);
		for (const job of ["lanes", "lanes-privileged"]) {
			const block =
				hoboCi
					.split(`\n  ${job}:\n`)[1]
					?.split(/\n {2}[A-Za-z0-9_-]+:\n/u)[0] ?? "";
			assert.match(
				block,
				/^ {4}uses: \.\/\.github\/workflows\/lane-bucket\.yml$/mu,
				job,
			);
			assert.doesNotMatch(block, /turbo-token|TURBO_TOKEN/u, job);
		}
		assert.ok(callers.includes("lane-bucket.yml"));
		const laneBucket = readFileSync(
			new URL("lane-bucket.yml", workflowDir),
			"utf8",
		);
		assert.doesNotMatch(laneBucket, /turbo-token|TURBO_TOKEN/u);
		const laneDir = new URL("../../scripts/ci/lanes/", import.meta.url);
		for (const name of readdirSync(laneDir).filter((file) =>
			file.endsWith(".sh"),
		))
			assert.doesNotMatch(
				readFileSync(new URL(name, laneDir), "utf8"),
				/turbo-api|HOBO_CI_TURBO_API|TURBO_API=/u,
				name,
			);
	});
});
