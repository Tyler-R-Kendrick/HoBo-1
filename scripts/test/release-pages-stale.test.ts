import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	COMPARE_FILE_LIMIT,
	decidePagesDeploy,
	formatGithubApiFailure,
	githubPagesSource,
	githubResponseMeta,
	isGithubRateLimited403,
	type PagesApiRequest,
	type PagesComparison,
	type PagesSource,
	parseCommitMessageForBranch,
	parseDeployedSha,
	requirePagesDeployedHead,
	retryDelayMsForGithub,
	sanitizeGithubErrorSnippet,
	shouldRetryGithubResponse,
} from "../lib/release-pages-stale.mts";
import {
	loadReleasePagesPathFilters,
	loadReleasePathFilters,
	parseReleasePagesPathFilters,
	RELEASE_PATHS_LANE,
} from "../lib/release-path-filters.mts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const filters = loadReleasePagesPathFilters(root);
const deployed = "93d367d9a7f58bfd2a442ea5b607cf633ffc09f2";
const head = "b13f2846000000000000000000000000000000aa";

function source(
	message: string | undefined,
	comparison?: PagesComparison,
): PagesSource {
	return {
		deployedMessage: async () => message,
		compare: async () => comparison,
	};
}

function ahead(files: readonly string[], truncated = false): PagesComparison {
	return { status: "ahead", files, truncated };
}

describe("parseDeployedSha", () => {
	it("reads the commit the release workflow names", () => {
		expect(parseDeployedSha(`deploy: ${deployed}`)).toBe(deployed);
	});

	it("reads the short commit scripts/release/deploy-site.mts names", () => {
		expect(parseDeployedSha("deploy: site + media @ 1a2b3c4d5\n\nbody")).toBe(
			"1a2b3c4d5",
		);
	});

	it("finds no commit in a message that names none", () => {
		expect(parseDeployedSha("Initial commit")).toBeUndefined();
		expect(parseDeployedSha("deploy: by hand")).toBeUndefined();
		expect(parseDeployedSha(`chore: mention ${deployed}`)).toBeUndefined();
	});
});

describe("requirePagesDeployedHead", () => {
	it("accepts the exact source recorded by the candidate", async () => {
		await expect(
			requirePagesDeployedHead({ head, source: source(`deploy: ${head}`) }),
		).resolves.toBeUndefined();
	});

	it("rejects a superseded or unverifiable candidate", async () => {
		for (const message of [
			undefined,
			"Initial commit",
			`deploy: ${deployed}`,
			`deploy: ${head.slice(0, 9)}`,
		]) {
			await expect(
				requirePagesDeployedHead({ head, source: source(message) }),
			).rejects.toThrow(/pages.*source/iu);
		}
	});

	it("propagates a failure to read the deployed source", async () => {
		await expect(
			requirePagesDeployedHead({
				head,
				source: {
					deployedMessage: async () => {
						throw new Error("API unavailable");
					},
					compare: async () => undefined,
				},
			}),
		).rejects.toThrow("API unavailable");
	});
});

describe("decidePagesDeploy", () => {
	it("publishes a site change no run deployed, however many commits ago it merged", async () => {
		const decision = await decidePagesDeploy({
			head,
			filters,
			source: source(
				`deploy: ${deployed}`,
				ahead([
					"apps/site/src/pages/index.astro",
					"packages/internal/ci/core/src/journal.ts",
				]),
			),
		});
		expect(decision.deploy).toBe(true);
		expect(decision.deployedSha).toBe(deployed);
	});

	it("skips when nothing on a release path changed since the last deploy", async () => {
		const decision = await decidePagesDeploy({
			head,
			filters,
			source: source(
				`deploy: ${deployed}`,
				ahead(["README.md", ".editorconfig"]),
			),
		});
		expect(decision).toMatchObject({ deploy: false, deployedSha: deployed });
	});

	it.each([
		"apps/site/src/pages/index.astro",
		"docs/ci/performance.md",
		"packages/internal/core/kernel/src/index.ts",
		"examples/browser-runtime/wit/world.wit",
		"apps/site/src/pages/index.astro",
		"version.json",
	])("publishes changes in the Pages build inputs: %s", async (path) => {
		const decision = await decidePagesDeploy({
			head,
			filters,
			source: source(`deploy: ${deployed}`, ahead([path])),
		});
		expect(decision.deploy).toBe(true);
	});

	it("deploys conservatively if the Pages checkout inputs cannot be parsed", async () => {
		const laneJson = readFileSync(join(root, RELEASE_PATHS_LANE), "utf8");
		const workflowYaml = readFileSync(
			join(root, ".github/workflows/cd-site.yml"),
			"utf8",
		);
		for (const unknownFilters of [
			parseReleasePagesPathFilters("env:\n", laneJson),
			parseReleasePagesPathFilters(workflowYaml, ""),
			parseReleasePagesPathFilters(workflowYaml, '{"paths":[]}'),
		]) {
			expect(unknownFilters).toEqual(["**"]);
			const decision = await decidePagesDeploy({
				head,
				filters: unknownFilters,
				source: source(`deploy: ${deployed}`, ahead(["unclassified/file"])),
			});
			expect(decision.deploy).toBe(true);
		}
	});

	it("reads the release paths from the release lanes, not a pull_request trigger", () => {
		expect(filters).not.toEqual(["**"]);
		expect(filters).toEqual(
			expect.arrayContaining(loadReleasePathFilters(root)),
		);
	});

	it("publishes when the changed-file list was cut off", async () => {
		const decision = await decidePagesDeploy({
			head,
			filters,
			source: source(`deploy: ${deployed}`, ahead(["README.md"], true)),
		});
		expect(decision.deploy).toBe(true);
	});

	it("skips when the published commit is this one", async () => {
		const decision = await decidePagesDeploy({
			head,
			filters,
			source: source(`deploy: ${head}`, { status: "identical" }),
		});
		expect(decision.deploy).toBe(false);
	});

	it("never puts an older commit back over a newer deploy", async () => {
		for (const force of [false, true]) {
			const decision = await decidePagesDeploy({
				head,
				filters,
				force,
				source: source(`deploy: ${deployed}`, { status: "behind" }),
			});
			expect(decision.deploy, `force=${force}`).toBe(false);
		}
	});

	it("publishes when what is published cannot be placed", async () => {
		const cases: readonly PagesSource[] = [
			source(undefined),
			source("Initial commit"),
			source(`deploy: ${deployed}`, undefined),
			source(`deploy: ${deployed}`, { status: "diverged" }),
		];
		for (const candidate of cases) {
			const decision = await decidePagesDeploy({
				head,
				filters,
				source: candidate,
			});
			expect(decision.deploy, decision.reason).toBe(true);
		}
	});

	it("publishes on request without a release path changing", async () => {
		const quiet = ahead(["docs/ci/performance.md"]);
		const asked = await decidePagesDeploy({
			head,
			filters,
			force: true,
			source: source(`deploy: ${deployed}`, quiet),
		});
		expect(asked.deploy).toBe(true);
		const again = await decidePagesDeploy({
			head,
			filters,
			force: true,
			source: source(`deploy: ${head}`, { status: "identical" }),
		});
		expect(again.deploy).toBe(true);
	});
});

describe("github api failures", () => {
	const secret = `ghp_${"a".repeat(36)}`;
	const pat = `github_pat_${"b".repeat(22)}_${"c".repeat(59)}`;
	const serverToken = `ghs_${"d".repeat(36)}`;

	it("redacts tokens, collapses whitespace, and keeps a short snippet", () => {
		const snippet = sanitizeGithubErrorSnippet(
			`  API\nrate   Bearer ${secret} ${pat} ${serverToken}\tkept  `,
		);
		expect(snippet).toBe("API rate [redacted] [redacted] [redacted] kept");
		expect(snippet).not.toContain(secret);
		expect(snippet).not.toContain("github_pat_");
		expect(snippet).not.toContain(serverToken);
		expect(sanitizeGithubErrorSnippet("x".repeat(240))).toHaveLength(200);
	});

	it("names the status, the rate-limit meta, and a sanitized body", () => {
		const headers = {
			"retry-after": "1",
			"x-ratelimit-remaining": "0",
			"x-ratelimit-limit": "5000",
			"x-ratelimit-reset": "1767225600",
			"x-ratelimit-resource": "core",
			"x-ratelimit-used": "5000",
			"x-github-request-id": "ABCD:1234",
			authorization: `Bearer ${secret}`,
		};
		expect(githubResponseMeta(headers)).toBe(
			"retry-after=1 x-ratelimit-remaining=0 x-ratelimit-limit=5000 x-ratelimit-reset=1767225600 x-ratelimit-resource=core x-ratelimit-used=5000 x-github-request-id=ABCD:1234",
		);
		const failure = formatGithubApiFailure({
			path: "/repos/Hobo-Labs/HoBo/branches/gh-pages",
			status: 403,
			text: JSON.stringify({
				message: `API rate limit exceeded Bearer ${secret}`,
			}),
			headers,
		});
		expect(failure).toContain(
			"GET /repos/Hobo-Labs/HoBo/branches/gh-pages: HTTP 403",
		);
		expect(failure).toContain("x-github-request-id=ABCD:1234");
		expect(failure).toContain("API rate limit exceeded");
		expect(failure).not.toContain(secret);
		expect(failure).not.toContain("authorization=");
	});

	it("retries rate limits, server errors, and an ambiguous 403", () => {
		expect(
			shouldRetryGithubResponse({ status: 429, headers: {}, text: "" }),
		).toBe(true);
		expect(
			shouldRetryGithubResponse({ status: 503, headers: {}, text: "" }),
		).toBe(true);
		expect(
			shouldRetryGithubResponse({ status: 401, headers: {}, text: "" }),
		).toBe(false);
		expect(
			shouldRetryGithubResponse({ status: 422, headers: {}, text: "" }),
		).toBe(false);
		for (const status of [403, 429, 503]) {
			expect(
				shouldRetryGithubResponse({
					status,
					headers: { "x-github-sso": "required" },
					text: "SAML enforcement required",
				}),
			).toBe(false);
		}
		expect(
			isGithubRateLimited403({
				status: 403,
				headers: { "x-ratelimit-remaining": "0" },
				text: "",
			}),
		).toBe(true);
		expect(
			isGithubRateLimited403({
				status: 403,
				headers: { "retry-after": "1" },
				text: "",
			}),
		).toBe(true);
		expect(
			isGithubRateLimited403({
				status: 429,
				headers: { "x-ratelimit-remaining": "0" },
				text: "rate limit",
			}),
		).toBe(false);
		expect(
			shouldRetryGithubResponse({
				status: 403,
				headers: {},
				text: "temporarily unavailable",
			}),
		).toBe(true);
		expect(
			shouldRetryGithubResponse({
				status: 403,
				headers: { "x-accepted-github-permissions": "contents=read" },
				text: "Resource not accessible by integration",
			}),
		).toBe(false);
		expect(
			shouldRetryGithubResponse({
				status: 403,
				headers: {
					"x-accepted-github-permissions": "contents=read",
					"x-ratelimit-remaining": "0",
				},
				text: "API rate limit exceeded",
			}),
		).toBe(true);
	});

	it("waits for Retry-After or a rate-limit reset before backing off", () => {
		expect(
			retryDelayMsForGithub({ attempt: 1, headers: { "retry-after": "1" } }),
		).toBe(1_000);
		expect(
			retryDelayMsForGithub({ attempt: 1, headers: { "retry-after": "120" } }),
		).toBe(120_000);
		expect(
			retryDelayMsForGithub({
				attempt: 1,
				headers: {
					"retry-after": "1",
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset": "1700000010",
				},
				nowMs: 1_700_000_000_000,
			}),
		).toBe(1_000);
		expect(
			retryDelayMsForGithub({
				attempt: 1,
				headers: {
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset": "1700000010",
				},
				nowMs: 1_700_000_000_000,
			}),
		).toBe(10_000);
		expect(
			retryDelayMsForGithub({
				attempt: 1,
				headers: {
					"x-ratelimit-remaining": "0",
					"x-ratelimit-reset": "1699999999",
				},
				nowMs: 1_700_000_000_000,
			}),
		).toBe(0);
		expect(retryDelayMsForGithub({ attempt: 1, headers: {} })).toBe(500);
		expect(retryDelayMsForGithub({ attempt: 3, headers: {} })).toBe(2_000);
		expect(
			retryDelayMsForGithub({ attempt: 10, headers: {}, baseMs: 500 }),
		).toBe(30_000);
		expect(
			retryDelayMsForGithub({ attempt: 2, headers: { "retry-after": "soon" } }),
		).toBe(1_000);
		expect(
			retryDelayMsForGithub({
				attempt: 2,
				headers: {
					"x-ratelimit-remaining": "1",
					"x-ratelimit-reset": "1700000010",
				},
				nowMs: 1_700_000_000_000,
			}),
		).toBe(1_000);
	});

	it("reads the message from a single commits API response", () => {
		expect(
			parseCommitMessageForBranch({
				sha: "fe6abc96",
				commit: { message: `deploy: ${deployed}` },
			}),
		).toBe(`deploy: ${deployed}`);
	});
});

describe("githubPagesSource", () => {
	type Answer = {
		readonly status: number;
		readonly body?: object;
		readonly text?: string;
		readonly headers?: Readonly<Record<string, string>>;
	};

	function api(routes: Readonly<Record<string, readonly Answer[]>>) {
		const calls: string[] = [];
		const served = new Map<string, number>();
		const request: PagesApiRequest = async (url) => {
			calls.push(url);
			const path = url.replace("https://api.github.com", "");
			const answers = routes[path] ?? [];
			const turn = served.get(path) ?? 0;
			served.set(path, turn + 1);
			const answer = answers[Math.min(turn, answers.length - 1)];
			if (!answer) throw new Error(`unexpected request ${path}`);
			const headers: Record<string, string> = {};
			for (const [key, value] of Object.entries(answer.headers ?? {})) {
				headers[key.toLowerCase()] = value;
			}
			return {
				status: answer.status,
				text: answer.text ?? JSON.stringify(answer.body ?? {}),
				headers,
			};
		};
		return { calls, request };
	}
	const repository = "Hobo-Labs/HoBo";
	const branchPath = `/repos/${repository}/branches/gh-pages`;
	const comparePath = `/repos/${repository}/compare/${deployed}...${head}?per_page=1`;
	const branchBody = {
		name: "gh-pages",
		commit: { sha: "fe6abc96", commit: { message: `deploy: ${deployed}` } },
	};

	it("reads the published commit's message", async () => {
		const { request } = api({
			[branchPath]: [{ status: 200, body: branchBody }],
		});
		const pages = githubPagesSource({ repository, token: "t", request });
		expect(await pages.deployedMessage()).toBe(`deploy: ${deployed}`);
	});

	it("reports a missing branch and an unknown base as absent", async () => {
		const { request } = api({
			[branchPath]: [{ status: 404 }],
			[comparePath]: [{ status: 404 }],
		});
		const pages = githubPagesSource({ repository, token: "t", request });
		expect(await pages.deployedMessage()).toBeUndefined();
		expect(await pages.compare(deployed, head)).toBeUndefined();
	});

	it("lists both sides of a rename and marks a full list as cut off", async () => {
		const many = Array.from({ length: COMPARE_FILE_LIMIT }, (_, i) => ({
			filename: `packages/a/${i}.ts`,
		}));
		const { request } = api({
			[comparePath]: [
				{
					status: 200,
					body: {
						status: "ahead",
						ahead_by: 2,
						files: [
							{
								filename: "docs/new.md",
								previous_filename: "apps/site/old.md",
							},
						],
					},
				},
				{ status: 200, body: { status: "ahead", files: many } },
			],
		});
		const pages = githubPagesSource({ repository, token: "t", request });
		expect(await pages.compare(deployed, head)).toEqual({
			status: "ahead",
			files: ["docs/new.md", "apps/site/old.md"],
			truncated: false,
		});
		expect(await pages.compare(deployed, head)).toMatchObject({
			truncated: true,
		});
	});

	it("passes on a relation that needs no file list", async () => {
		const { request } = api({
			[comparePath]: [{ status: 200, body: { status: "behind", files: [] } }],
		});
		const pages = githubPagesSource({ repository, token: "t", request });
		expect(await pages.compare(deployed, head)).toEqual({ status: "behind" });
	});

	it("retries a failing request, then gives up loudly", async () => {
		const flaky = api({
			[branchPath]: [{ status: 502 }, { status: 200, body: branchBody }],
		});
		const sleeps: number[] = [];
		const pages = githubPagesSource({
			repository,
			token: "t",
			request: flaky.request,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(await pages.deployedMessage()).toBe(`deploy: ${deployed}`);
		expect(sleeps).toEqual([500]);

		const down = api({ [branchPath]: [{ status: 503 }] });
		const broken = githubPagesSource({
			repository,
			token: "t",
			request: down.request,
			sleep: async () => {},
		});
		await expect(broken.deployedMessage()).rejects.toThrow(/HTTP 503/);
		expect(down.calls).toHaveLength(6);
	});

	it("reads the branch after an ambiguous 403", async () => {
		const flaky = api({
			[branchPath]: [
				{ status: 403, body: { message: "temporarily unavailable" } },
				{ status: 200, body: branchBody },
			],
		});
		const sleeps: number[] = [];
		const pages = githubPagesSource({
			repository,
			token: "t",
			request: flaky.request,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(await pages.deployedMessage()).toBe(`deploy: ${deployed}`);
		expect(sleeps).toEqual([500]);
		expect(flaky.calls).toEqual([
			`https://api.github.com${branchPath}`,
			`https://api.github.com${branchPath}`,
		]);
	});

	it("waits the Retry-After on a rate-limited 403", async () => {
		const flaky = api({
			[branchPath]: [
				{
					status: 403,
					headers: { "retry-after": "1", "x-ratelimit-remaining": "0" },
					body: { message: "You have exceeded a secondary rate limit" },
				},
				{ status: 200, body: branchBody },
			],
		});
		const sleeps: number[] = [];
		const pages = githubPagesSource({
			repository,
			token: "t",
			request: flaky.request,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		expect(await pages.deployedMessage()).toBe(`deploy: ${deployed}`);
		expect(sleeps).toEqual([1000]);
	});

	it("reports the rate-limit body and request id after three 403s", async () => {
		const secret = `ghp_${"d".repeat(36)}`;
		const limited = api({
			[branchPath]: [
				{
					status: 403,
					headers: {
						"x-ratelimit-remaining": "0",
						"x-ratelimit-limit": "5000",
						"x-github-request-id": "ABCD:1234",
					},
					body: {
						message: `API rate limit exceeded for user Bearer ${secret}`,
					},
				},
			],
		});
		const pages = githubPagesSource({
			repository,
			token: "t",
			request: limited.request,
			attempts: 3,
			sleep: async () => {},
		});
		let message = "";
		try {
			await pages.deployedMessage();
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain(
			`GET /repos/${repository}/branches/gh-pages: HTTP 403`,
		);
		expect(message).toContain("API rate limit exceeded for user");
		expect(message).toContain("x-github-request-id=ABCD:1234");
		expect(message).not.toContain(secret);
		expect(message).not.toContain("ghp_");
		expect(
			limited.calls.filter((url) => url.endsWith("/branches/gh-pages")),
		).toHaveLength(3);
	});

	it("reads the commit when the branch endpoint keeps answering 403", async () => {
		const commitPath = `/repos/${repository}/commits/gh-pages`;
		const blocked = api({
			[branchPath]: [
				{
					status: 403,
					body: { message: "temporarily unavailable" },
				},
			],
			[commitPath]: [
				{
					status: 200,
					body: {
						sha: "fe6abc96",
						commit: { message: `deploy: ${deployed}` },
					},
				},
			],
		});
		const pages = githubPagesSource({
			repository,
			token: "t",
			request: blocked.request,
			sleep: async () => {},
		});
		expect(await pages.deployedMessage()).toBe(`deploy: ${deployed}`);
		expect(
			blocked.calls.filter((url) => url.endsWith("/branches/gh-pages")),
		).toHaveLength(6);
		expect(blocked.calls.at(-1)).toBe(`https://api.github.com${commitPath}`);
	});

	it.each([
		{ label: "malformed JSON", answer: { status: 200, text: "not json" } },
		{ label: "an unexpected shape", answer: { status: 200, body: {} } },
	])(
		"preserves the branch failure when the commit fallback returns $label",
		async ({ answer }) => {
			const commitPath = `/repos/${repository}/commits/gh-pages`;
			const blocked = api({
				[branchPath]: [
					{
						status: 403,
						headers: { "x-accepted-github-permissions": "contents=read" },
						body: { message: "Resource not accessible by integration" },
					},
				],
				[commitPath]: [answer],
			});
			const pages = githubPagesSource({
				repository,
				token: "t",
				request: blocked.request,
			});
			await expect(pages.deployedMessage()).rejects.toThrow(/HTTP 403/);
			expect(blocked.calls).toEqual([
				`https://api.github.com${branchPath}`,
				`https://api.github.com${commitPath}`,
			]);
		},
	);

	it("does not use the commit fallback when the budget stops a retryable 403", async () => {
		const commitPath = `/repos/${repository}/commits/gh-pages`;
		const limited = api({
			[branchPath]: [
				{
					status: 403,
					headers: { "x-ratelimit-remaining": "0" },
					body: { message: "API rate limit exceeded" },
				},
			],
			[commitPath]: [
				{
					status: 200,
					body: { commit: { message: `deploy: ${deployed}` } },
				},
			],
		});
		const pages = githubPagesSource({
			repository,
			token: "t",
			request: limited.request,
			deadlineMs: performance.now(),
			sleep: async () => {},
		});
		await expect(pages.deployedMessage()).rejects.toThrow(/HTTP 403/);
		expect(limited.calls).toEqual([`https://api.github.com${branchPath}`]);
	});

	it("treats a missing branch as unpublished and does not read commits", async () => {
		const missing = api({ [branchPath]: [{ status: 404 }] });
		const pages = githubPagesSource({
			repository,
			token: "t",
			request: missing.request,
		});
		expect(await pages.deployedMessage()).toBeUndefined();
		expect(missing.calls).toEqual([`https://api.github.com${branchPath}`]);
	});

	it("does not wait once the job budget is spent", async () => {
		const flaky = api({
			[branchPath]: [{ status: 502 }, { status: 200, body: branchBody }],
		});
		const sleeps: number[] = [];
		const pages = githubPagesSource({
			repository,
			token: "t",
			request: flaky.request,
			deadlineMs: performance.now(),
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		await expect(pages.deployedMessage()).rejects.toThrow(/HTTP 502/);
		expect(sleeps).toEqual([]);
		expect(flaky.calls).toHaveLength(1);
	});

	it("does not retry a permission 403", async () => {
		const denied = api({
			[branchPath]: [
				{
					status: 403,
					headers: { "x-accepted-github-permissions": "contents=read" },
					body: { message: "Resource not accessible by integration" },
				},
			],
		});
		const sleeps: number[] = [];
		const pages = githubPagesSource({
			repository,
			token: "t",
			request: denied.request,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		await expect(pages.deployedMessage()).rejects.toThrow(/HTTP 403/);
		expect(sleeps).toEqual([]);
		expect(
			denied.calls.filter((url) => url.endsWith("/branches/gh-pages")),
		).toHaveLength(1);
		expect(denied.calls.some((url) => url.includes("/commits/"))).toBe(true);
	});

	it("refuses an answer that is not the documented shape", async () => {
		const { request } = api({
			[comparePath]: [{ status: 200, body: { status: "sideways" } }],
		});
		const pages = githubPagesSource({
			repository,
			token: "t",
			request,
			sleep: async () => {},
		});
		await expect(pages.compare(deployed, head)).rejects.toThrow(/compare/);
	});
});

describe("check-release-pages-stale CLI", () => {
	const cli = join(root, "scripts/release/check-release-pages-stale.mts");

	it("rejects a head that is not a full commit sha", () => {
		const result = spawnSync(
			process.execPath,
			["--no-warnings", cli, "--head", "main"],
			{ encoding: "utf8" },
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("usage:");
	});

	it("fails a stable promotion when the published source changed or cannot be read", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-pages-stable-cli-"));
		try {
			const mock = join(dir, "mock-fetch.mjs");
			writeFileSync(
				mock,
				`globalThis.fetch = async () => new Response(JSON.stringify({commit:{commit:{message:process.env.HOBO_TEST_PAGES_MESSAGE}}}), {status:Number(process.env.HOBO_TEST_PAGES_STATUS)});\n`,
			);
			for (const [message, status, expected] of [
				[`deploy: ${head}`, "200", 0],
				[`deploy: ${deployed}`, "200", 1],
				["", "404", 1],
			] as const) {
				const result = spawnSync(
					process.execPath,
					["--import", mock, cli, "--head", head, "--require-deployed-head"],
					{
						encoding: "utf8",
						env: {
							...process.env,
							GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
							GITHUB_TOKEN: "test",
							HOBO_TEST_PAGES_MESSAGE: message,
							HOBO_TEST_PAGES_STATUS: status,
						},
					},
				);
				expect(result.status, result.stderr).toBe(expected);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("scheduled Pages release", () => {
	const workflow = readFileSync(
		join(root, ".github/workflows/cd-site.yml"),
		"utf8",
	);
	const scheduled = readFileSync(
		join(root, "apps/site/ci/scheduled.mts"),
		"utf8",
	);
	function job(id: string): string {
		const start = workflow.indexOf(`\n  ${id}:\n`);
		expect(start, id).toBeGreaterThan(-1);
		const rest = workflow.slice(start + 1);
		const end = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
		return end < 0 ? rest : rest.slice(0, end + 1);
	}

	it("starts a candidate only when the published revision needs an update", () => {
		expect(job("freshness")).toContain(
			"scripts/release/check-release-pages-stale.mts",
		);
		expect(job("relay-candidate")).toContain("needs: freshness");
		expect(job("relay-candidate")).toContain(
			"if: ${{ !cancelled() && needs.freshness.result == 'success' && needs.freshness.outputs.deploy == 'true' }}",
		);
		expect(job("candidate")).toContain("needs: [relay-candidate, freshness]");
		expect(job("candidate")).toContain(
			"if: ${{ !cancelled() && needs.relay-candidate.result == 'success' && needs.freshness.result == 'success' && needs.freshness.outputs.deploy == 'true' }}",
		);
		expect(job("relay-publish")).toContain("needs: candidate");
		expect(job("relay-publish")).toContain(
			"if: ${{ !cancelled() && needs.candidate.result == 'success' }}",
		);
		expect(job("publish")).toContain("needs: [relay-publish, candidate]");
		expect(job("publish")).toContain(
			"if: ${{ !cancelled() && needs.relay-publish.result == 'success' }}",
		);
		const train = readFileSync(
			join(root, ".github/workflows/release-hobo.yml"),
			"utf8",
		);
		expect(train).not.toMatch(/needs\.release-pages|publish_pages/u);
	});

	it("checks out every file the gate script loads", () => {
		const gate = job("freshness");
		for (const path of [
			".github/workflows/cd-site.yml",
			".github/actions/ci-runner-preflight/hosted-toolchain.sh",
			"scripts/release/check-release-pages-stale.mts",
			"scripts/lib/release-pages-stale.mts",
			"scripts/lib/release-path-filters.mts",
			RELEASE_PATHS_LANE,
		]) {
			expect(gate, path).toContain(`            ${path}\n`);
		}
	});

	it("runs from those files alone, before any pnpm install", () => {
		const after = job("freshness").split("sparse-checkout: |\n")[1] ?? "";
		const block = after.split("\n");
		const end = block.findIndex((line) => !/^ {12}\S/.test(line));
		const sparse = block
			.slice(0, end < 0 ? block.length : end)
			.map((line) => line.trim());
		expect(sparse.length).toBeGreaterThan(0);
		const copy = mkdtempSync(join(tmpdir(), "release-pages-gate-"));
		try {
			for (const path of sparse) {
				mkdirSync(dirname(join(copy, path)), { recursive: true });
				copyFileSync(join(root, path), join(copy, path));
			}
			const run = spawnSync(
				process.execPath,
				["--no-warnings", "scripts/release/check-release-pages-stale.mts"],
				{ cwd: copy, encoding: "utf8" },
			);
			expect(run.stderr).not.toMatch(/ERR_MODULE_NOT_FOUND|Cannot find/);
			expect(run.status, run.stderr).toBe(2);
		} finally {
			rmSync(copy, { recursive: true, force: true });
		}
	});

	it("serializes promotion and rechecks freshness under the release lock", () => {
		expect(workflow).toMatch(
			/\nconcurrency:\n {2}group: hobo-release-pages\n {2}cancel-in-progress: false/u,
		);
		const publish = scheduled.slice(
			scheduled.indexOf("async function publish"),
		);
		expect(publish).toMatch(
			/await decidePagesDeploy[\s\S]*?if \(!decision.deploy\) return;[\s\S]*?await qualifySiteCandidate/u,
		);
		expect(publish).toContain("Number(process.env.GITHUB_RUN_ATTEMPT) > 1");
	});

	it("permits only scheduled releases and dispatches from main", () => {
		const triggers = workflow.slice(
			workflow.indexOf("\non:"),
			workflow.indexOf("\npermissions:"),
		);
		expect(triggers).toContain("schedule:");
		expect(triggers).toContain("workflow_dispatch:");
		expect(triggers).not.toMatch(/pull_request|merge_group|push:/u);
		expect(job("freshness")).toContain(
			"runs-on: ${{ needs.relay-freshness.outputs.runner }}",
		);
		expect(job("relay-freshness")).toContain("github.ref == 'refs/heads/main'");
		expect(job("freshness")).toContain("needs: [relay-freshness]");
	});

	it("checks the source and deployed revision before promoting the same Freight home", () => {
		const publish = scheduled.slice(
			scheduled.indexOf("async function publish"),
		);
		expect(publish).toMatch(
			/await qualifySiteCandidate\(\{ dist, home \}\);[\s\S]*?await requirePagesDeployedHead[\s\S]*?await promoteSiteStable\(\{ home \}\)/u,
		);
		expect(job("publish")).toContain(
			"HOBO_RELEASE_REVISION: ${{ github.sha }}",
		);
		expect(
			readFileSync(join(root, "scripts/release/deploy-site.mts"), "utf8"),
		).toContain(
			'"hobo.cd/github.commit-message": `deploy: ${releaseSource(env).commit}`',
		);
	});

	it("assembles and checks the site and browser runtime together", () => {
		const tasks = readFileSync(join(root, ".mise/tasks/site.toml"), "utf8");
		expect(tasks).toContain('depends = ["pages:astro"]');
		expect(tasks).toContain('depends = ["pages:verify-dist"]');
		expect(scheduled).toContain('"index.html"');
		expect(scheduled).not.toContain('"media/index.html"');
		expect(scheduled).toContain('"examples/runtime/manifest.json"');
	});

	it("lists its own script and library among the release paths", () => {
		expect(loadReleasePathFilters(root)).toContain(
			"scripts/lib/release-pages-stale.mts",
		);
		expect(loadReleasePathFilters(root)).toContain(
			"scripts/test/release-pages-stale.test.ts",
		);
	});
});
