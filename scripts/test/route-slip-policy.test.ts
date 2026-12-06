import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import {
	askSlip,
	type JsonValue,
	main,
	NO_ROUTING_SLIP,
	parseRouteArgs,
	routeAnnotation,
	routeClass,
	TRUNK_EVENTS,
	workflowFile,
} from "../ci/route-runner.mts";
import {
	ROUTING_SLIP_READ_TIMEOUT_MS,
	RUNNER_ROUTING_PATH,
	type RunnerRouting,
	readRunnerRouting,
} from "../ci/runner-routing.mts";

describe("the run's slip class", () => {
	const pullRequest = (head: string | null, base: string) => ({
		pull_request: {
			head: { repo: head === null ? null : { full_name: head } },
			base: { repo: { full_name: base } },
		},
	});
	it("is trunk for trunk events, fork for another repository's pull request, else pr", () => {
		for (const event of TRUNK_EVENTS)
			assert.equal(routeClass(event, undefined), "trunk", event);
		assert.equal(
			routeClass(
				"pull_request",
				pullRequest("Hobo-Labs/HoBo", "hobo-labs/hobo"),
			),
			"pr",
		);
		assert.equal(
			routeClass("pull_request", pullRequest("someone/HoBo", "Hobo-Labs/HoBo")),
			"fork",
		);

		assert.equal(
			routeClass("pull_request", pullRequest(null, "Hobo-Labs/HoBo")),
			"fork",
		);
		assert.equal(routeClass("schedule", undefined), "trunk");
		assert.equal(routeClass("pull_request", undefined), "fork");
	});
});

const slipFixture = (name: string): JsonValue =>
	JSON.parse(
		readFileSync(
			new URL(
				`../../packages/providers/ci/gh-actions/data-models/fixtures/valid/${name}`,
				import.meta.url,
			),
			"utf8",
		),
	);

const SLIP_NOW = Date.parse("2026-11-13T16:01:00.000Z");
const OPEN_SLIP = JSON.stringify(slipFixture("routing-slip.json"));
const REFUSED_SLIP = JSON.stringify(slipFixture("routing-slip-refused.json"));
const SLIP_SHA = "5".repeat(40);

const slipApi =
	(
		message: string | undefined,
		asked: string[] = [],
		headers: Headers[] = [],
	): typeof fetch =>
	async (url, init) => {
		asked.push(String(url));
		headers.push(new Headers(init?.headers));
		if (String(url).endsWith("/git/ref/hobo/routing-slip"))
			return message === undefined
				? Response.json({ message: "Not Found" }, { status: 404 })
				: Response.json({
						ref: "refs/hobo/routing-slip",
						object: { type: "commit", sha: SLIP_SHA },
					});
		if (String(url).endsWith(`/git/commits/${SLIP_SHA}`))
			return Response.json({ sha: SLIP_SHA, message });
		return Response.json({ message: "unexpected" }, { status: 500 });
	};
const COMMITTED = readFileSync(
	new URL("../../.hobo/ci.json", import.meta.url),
	"utf8",
);

const withRouting = (
	change: (
		routing: { -readonly [K in keyof RunnerRouting]: RunnerRouting[K] },
	) => void,
) => {
	const project = JSON.parse(COMMITTED);
	change(project.runnerRouting);
	return JSON.stringify(project);
};

const labels = readRunnerRouting(COMMITTED)?.labels;
if (!labels) throw new Error("missing test labels");
describe("the routing slip", () => {
	const ask = (
		message: string | undefined,
		routeClassName: "pr" | "fork" | "trunk" = "pr",
		overrides: { repository?: string; nowMs?: number } = {},
	) =>
		askSlip({
			apiUrl: "https://api.github.test/",
			repository: overrides.repository ?? "Hobo-Labs/HoBo",
			token: "job-token",
			labels: labels,
			routeClass: routeClassName,
			nowMs: () => overrides.nowMs ?? SLIP_NOW,
			fetch: slipApi(message),
		});

	it("decides the run's class, and says whose slip it was", async () => {
		const open = await ask(OPEN_SLIP, "trunk");
		assert.ok(open.ok);
		assert.deepEqual(open.decision, {
			tier: "fleet",
			runner: "hobo-trunk",
			reason: "relay: slip from oracle-box-1@c7ec8d449, fleet-busy",
			refusedBy: "none",
			slip: {
				kind: "used",
				reason: "fleet-busy",
				from: "oracle-box-1@c7ec8d449",
			},
		});
		assert.deepEqual(await ask(REFUSED_SLIP, "trunk"), {
			ok: false,
			why: "stalled",
			usableSlip: true,
		});
	});

	it("refuses each affected class without naming a runner", async () => {
		assert.deepEqual(await ask(REFUSED_SLIP, "fork"), {
			ok: false,
			why: "no-node",
			usableSlip: true,
		});
		assert.deepEqual(await ask(REFUSED_SLIP, "pr"), {
			ok: false,
			why: "no-capacity",
			usableSlip: true,
		});
	});

	it("is read with two GET calls and the job's own token, and none at all when absent", async () => {
		const asked: string[] = [];
		const headers: Headers[] = [];
		await askSlip({
			apiUrl: "https://api.github.test",
			repository: "Hobo-Labs/HoBo",
			token: "job-token",
			labels: labels,
			routeClass: "pr",
			nowMs: () => SLIP_NOW,
			fetch: slipApi(OPEN_SLIP, asked, headers),
		});
		assert.deepEqual(asked, [
			"https://api.github.test/repos/Hobo-Labs/HoBo/git/ref/hobo/routing-slip",
			`https://api.github.test/repos/Hobo-Labs/HoBo/git/commits/${SLIP_SHA}`,
		]);
		for (const header of headers)
			assert.equal(header.get("authorization"), "Bearer job-token");
		assert.deepEqual(await ask(undefined), {
			ok: false,
			why: NO_ROUTING_SLIP,
		});
	});

	it("is never used expired, for another repository, naming a label the policy does not allow, or malformed", async () => {
		type SlipRecord = {
			version: number;
			extra?: boolean;
			classes: { pr: { runner: string; tier: string; reason: string } };
		};
		const slip = (change: (record: SlipRecord) => void) => {
			const record = JSON.parse(OPEN_SLIP);
			change(record);
			return JSON.stringify(record);
		};
		assert.deepEqual(
			await ask(OPEN_SLIP, "pr", { nowMs: SLIP_NOW + 600_000 }),
			{
				ok: false,
				why: "slip expired",
			},
		);
		assert.deepEqual(await ask(OPEN_SLIP, "pr", { repository: "acme/app" }), {
			ok: false,
			why: "slip names another repository",
		});
		assert.deepEqual(
			await ask(
				slip((record) => {
					record.classes.pr = {
						runner: "attacker-box",
						tier: "fleet",
						reason: "fleet-open",
					};
				}),
			),
			{ ok: false, why: "slip names a label not in runnerRouting.labels" },
		);
		for (const message of [
			slip((record) => {
				record.classes.pr.runner = labels.github;
			}),
			JSON.stringify(slipFixture("routing-slip-pinned.json")),
		])
			assert.deepEqual(await ask(message), {
				ok: false,
				why: "slip conflicts with committed automatic routing",
			});
		assert.deepEqual(await ask(OPEN_SLIP, "pr", { nowMs: SLIP_NOW - 61_000 }), {
			ok: false,
			why: "slip expired",
		});
		for (const message of [
			"not json",
			slip((record) => {
				record.classes.pr = {
					runner: labels.github,
					tier: "github",
					reason: "no-capacity",
				};
			}),
			slip((record) => {
				record.version = 2;
			}),
			slip((record) => {
				record.extra = true;
			}),
		])
			assert.deepEqual(await ask(message), {
				ok: false,
				why: "slip malformed",
			});
	});

	it("bounds the slip read to three seconds when GitHub does not answer", async (context) => {
		const controller = new AbortController();
		const timeout = context.mock.method(
			AbortSignal,
			"timeout",
			() => controller.signal,
		);
		const hanging: typeof fetch = (_, init) => {
			assert.equal(init?.signal, controller.signal);
			controller.abort(new DOMException("request timed out", "TimeoutError"));
			return Promise.reject(controller.signal.reason);
		};
		const reading = await askSlip({
			apiUrl: "https://api.github.test",
			repository: "Hobo-Labs/HoBo",
			token: "job-token",
			labels,
			routeClass: "pr",
			nowMs: () => SLIP_NOW,
			fetch: hanging,
		});
		assert.deepEqual(reading, {
			ok: false,
			why: "the routing slip was not read in time",
		});
		assert.equal(ROUTING_SLIP_READ_TIMEOUT_MS, 3000);
		assert.deepEqual(
			timeout.mock.calls.map((call) => call.arguments),
			[[3000]],
		);
	});

	it("reads an API failure as no slip, and says which", async () => {
		const failing: typeof fetch = async () =>
			Response.json({ message: "boom" }, { status: 502 });
		assert.deepEqual(
			await askSlip({
				apiUrl: "https://api.github.test",
				repository: "Hobo-Labs/HoBo",
				token: "",
				labels: labels,
				routeClass: "pr",
				nowMs: () => SLIP_NOW,
				fetch: failing,
			}),
			{ ok: false, why: "the routing slip could not be read (HTTP 502)" },
		);
	});
});

describe("the workflow routing entry point", () => {
	const env = {
		GITHUB_EVENT_NAME: "pull_request",
		GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
		GITHUB_TOKEN: "job-token",
	};
	it("keeps missing, malformed and expired slips on GitHub-hosted without consulting queue activity", async () => {
		const temp = mkdtempSync(join(tmpdir(), "hobo-route-slip-"));
		const log = console.log;
		try {
			const output = join(temp, "outputs");
			for (const [message, why] of [
				[undefined, "no routing slip"],
				["{}", "slip malformed"],
				[OPEN_SLIP, "slip expired"],
			] as const) {
				writeFileSync(output, "");
				const requests: string[] = [];
				const lines: string[] = [];
				console.log = (...parts: unknown[]) => {
					lines.push(parts.map(String).join(" "));
				};
				const decision = await main(
					[],
					{ ...env, GITHUB_OUTPUT: output },
					{
						routingConfig: COMMITTED,
						now: () => SLIP_NOW + 600000,
						fetch: slipApi(message, requests),
					},
				);
				console.log = log;
				assert.deepEqual(
					[decision.tier, decision.runner, decision.refusedBy, decision.slip],
					["github", "ubuntu-24.04", "slip", { kind: "fallback", why }],
				);
				assert.ok(
					requests.length > 0 && requests.every((url) => url.includes("/git/")),
				);
				assert.match(readFileSync(output, "utf8"), /^runner=ubuntu-24\.04$/m);
				assert.ok(
					lines.includes(
						`::notice title=hobo-ci-route::${JSON.stringify({ v: 2, workflow: "", slip: "refused", why, refusedBy: "slip" })}`,
					),
				);
				assert.ok(
					lines.some((line) =>
						line.startsWith(
							`::warning title=hobo-ci-route-fallback::routing slip not used (${why}); using GitHub-hosted ubuntu-24.04`,
						),
					),
				);
			}
		} finally {
			console.log = log;
			rmSync(temp, { recursive: true, force: true });
		}
	});

	it("keeps a stale slip with a generic GitHub-hosted runner on GitHub-hosted", async () => {
		const stale = JSON.stringify({
			version: 1,
			repository: "hobo-labs/hobo",
			issuedAt: "2026-11-15T00:00:00.000Z",
			expiresAt: "2026-11-15T00:10:00.000Z",
			classes: {
				pr: { runner: "ubuntu-24.04", tier: "github", reason: "no-capacity" },
				fork: { runner: "ubuntu-24.04", tier: "github", reason: "no-capacity" },
				trunk: {
					runner: "ubuntu-24.04",
					tier: "github",
					reason: "no-capacity",
				},
			},
			relay: { nodeId: "relay-1", commit: "26051deb" },
		});
		for (const event of ["push", "pull_request"]) {
			const decision = await main(
				[],
				{ ...env, GITHUB_EVENT_NAME: event },
				{
					routingConfig: COMMITTED,
					now: () => Date.parse("2026-12-05T17:00:00.000Z"),
					fetch: slipApi(stale),
				},
			);
			assert.deepEqual(
				[decision.tier, decision.runner, decision.refusedBy, decision.slip],
				[
					"github",
					"ubuntu-24.04",
					"slip",
					{ kind: "fallback", why: "slip malformed" },
				],
			);
		}
	});

	it("routes from the current slip and reports the job class", async () => {
		const decision = await main([], env, {
			routingConfig: COMMITTED,
			now: () => SLIP_NOW,
			fetch: slipApi(OPEN_SLIP),
		});
		assert.equal(decision.tier, "fleet");
		assert.equal(decision.runner, "hobo");
		assert.equal(decision.slip?.kind, "used");
	});
	it("never dispatches to the fleet tier when a configured fleet label is also the paid label", async () => {
		const record = JSON.parse(OPEN_SLIP);
		for (const name of ["pr", "fork"])
			record.classes[name].runner = labels.github;
		const decision = await main([], env, {
			routingConfig: withRouting((policy) => {
				policy.labels = { ...policy.labels, fleet: labels.github };
			}),
			now: () => SLIP_NOW,
			fetch: slipApi(JSON.stringify(record)),
		});
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy, decision.slip],
			[
				"github",
				labels.github,
				"slip",
				{
					kind: "fallback",
					why: "slip conflicts with committed automatic routing",
				},
			],
		);
	});
	it("refuses a local pin when the pull request cannot be verified as same-repository", async () => {
		await assert.rejects(
			main(["--route=local"], env, { routingConfig: COMMITTED }),
			/cannot admit a fork/,
		);
		const decision = await main([], env, {
			routingConfig: COMMITTED,
			now: () => SLIP_NOW,
			fetch: slipApi(REFUSED_SLIP),
		});
		assert.deepEqual(
			[decision.tier, decision.runner, decision.refusedBy, decision.slip],
			["github", "ubuntu-24.04", "slip", { kind: "fallback", why: "no-node" }],
		);
	});
	it("honors all explicit pins without reading the slip and lets a run override a committed pin", async () => {
		for (const [mode, label] of [
			["fleet", "hobo"],
			["local", "hobo-local-host"],
			["github", "ubuntu-24.04"],
		]) {
			const fetchers: string[] = [];
			const decision = await main([`--route=${mode}`], env, {
				eventPayload: {
					pull_request: {
						head: { repo: { full_name: "Hobo-Labs/HoBo" } },
						base: { repo: { full_name: "Hobo-Labs/HoBo" } },
					},
				},
				routingConfig: withRouting((p) => {
					p.pin = "fleet";
				}),
				fetch: slipApi(undefined, fetchers),
			});
			assert.equal(decision.runner, label);
			assert.equal(decision.slip?.kind, "unasked");
			assert.deepEqual(fetchers, []);
		}
		const configured = await main([], env, {
			routingConfig: withRouting((p) => {
				p.pin = "github";
			}),
		});
		assert.equal(configured.tier, "github");
	});
	it("requires a valid checkout policy even for a pin", async () => {
		await assert.rejects(
			main(["--route", "github"], env, { routingConfig: "{}" }),
			/valid runnerRouting/,
		);
	});
	it("accepts only an explicit routing mode", () => {
		assert.equal(parseRouteArgs([]).route, "auto");
		assert.equal(parseRouteArgs(["--route", "fleet"]).route, "fleet");
		assert.throws(() => parseRouteArgs(["--route", "other"]));
	});
});
describe("the route notice", () => {
	it("is one line a workflow command cannot cut short", () => {
		const line = routeAnnotation(
			{
				tier: "fleet",
				runner: "hobo",
				reason: "",
				refusedBy: "none",
				slip: { kind: "used", from: "test", reason: "100% down\nnext" },
			},
			"hobo-ci.yml",
		);
		assert.doesNotMatch(line, /\n|\r/);
		assert.match(line, /^::notice title=hobo-ci-route::\{"v":2,/);
		assert.match(line, /100%25 down/);
		assert.match(line, /"refusedBy":"none"/);
	});

	it("names the workflow file the run belongs to", () => {
		assert.equal(
			workflowFile({
				GITHUB_WORKFLOW_REF:
					"Hobo-Labs/HoBo/.github/workflows/pricing-ci.yml@refs/pull/7/merge",
			}),
			"pricing-ci.yml",
		);
		assert.equal(
			workflowFile({ GITHUB_WORKFLOW: "HoBo CI Fabric" }),
			"HoBo CI Fabric",
		);
	});
});

describe("the routing step without a decision", () => {
	const root = resolve(import.meta.dirname, "..", "..");

	const script = (() => {
		const lines = readFileSync(
			join(root, ".github/actions/route-runner/action.yml"),
			"utf8",
		).split("\n");
		const step = lines.indexOf("    - id: route");
		const run = lines.indexOf("      run: |", step);
		assert.ok(step > -1 && run > step);
		const body: string[] = [];
		for (const line of lines.slice(run + 1)) {
			if (line.trim() !== "" && !line.startsWith("        ")) break;
			body.push(line.slice(8));
		}
		return body.join("\n");
	})();

	const runAction = (chosen: { route?: string; config?: string }) => {
		const expressions = script
			.replace(/^route='\$\{\{.*\}\}'$/m, `route='${chosen.route ?? "auto"}'`)
			.replace(/^include_own_run='\$\{\{.*\}\}'$/m, "include_own_run='false'")
			.replace(/^attested='\$\{\{.*\}\}'$/m, "attested='false'");
		assert.doesNotMatch(expressions, /\$\{\{/);
		const dir = mkdtempSync(join(tmpdir(), "hobo-route-fallback-"));
		try {
			const actionPath = join(dir, ".github/actions/route-runner");
			mkdirSync(actionPath, { recursive: true });
			for (const path of [
				"scripts/ci/route-runner.mts",
				"scripts/ci/cache-sync.mts",
				"scripts/ci/runner-routing.mts",
				"scripts/ci/pool-routing.mts",
				"packages/ci/core/src/pool-authorization.ts",
			]) {
				mkdirSync(dirname(join(dir, path)), { recursive: true });
				copyFileSync(join(root, path), join(dir, path));
			}
			if (chosen.config !== undefined) {
				mkdirSync(join(dir, ".hobo"));
				writeFileSync(join(dir, ".hobo", "ci.json"), chosen.config);
			}
			const output = join(dir, "output");
			writeFileSync(output, "");
			const run = spawnSync("bash", ["-c", expressions], {
				cwd: root,
				encoding: "utf8",
				env: {
					PATH: process.env.PATH ?? "",
					GITHUB_OUTPUT: output,
					GITHUB_WORKSPACE: dir,
					GITHUB_EVENT_NAME: "push",
					GITHUB_API_URL: "http://127.0.0.1:9",
					GITHUB_ACTION_PATH: actionPath,
				},
			});
			assert.equal(run.error, undefined);
			return {
				status: run.status,
				stdout: run.stdout,
				stderr: run.stderr,
				output: readFileSync(output, "utf8"),
			};
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	};
	it("refuses dispatch with missing or invalid policy, including explicit pins", () => {
		for (const chosen of [
			{},
			{ route: "fleet", config: "{}" },
			{ config: "{bad" },
			{ config: '{"runnerRouting":{}}' },
		]) {
			const result = runAction(chosen);
			assert.equal(result.status, 1, result.stdout);
			assert.match(result.stderr, /valid runnerRouting/);
			assert.equal(result.output, "");
		}
	});

	it("keeps the automatic route on GitHub-hosted when no slip can be read", () => {
		const result = runAction({ config: COMMITTED });
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.output, /^runner=ubuntu-24\.04$/m);
		assert.match(result.output, /^tier=github$/m);
		assert.match(
			result.stdout,
			/::warning title=hobo-ci-route-fallback::routing slip not used/,
		);
	});

	it("publishes the selected runner when the checkout has a valid policy", () => {
		const result = runAction({ route: "fleet", config: COMMITTED });
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.output, /^runner=hobo-trunk$/m);
	});

	it("passes what the run chose to the script as arguments, never as environment", () => {
		assert.match(
			script,
			/scripts\/ci\/route-runner\.mts" \\\n\s+--route "\$\{route\}"/,
		);

		assert.ok(
			script.includes(
				`route='\${{ contains(fromJSON('["auto","fleet","local","github"]'), inputs.route) && inputs.route || 'INVALID' }}'`,
			),
		);
		assert.doesNotMatch(script, /HOBO_CI_/);
	});
});

describe("the workflows that route", () => {
	const root = resolve(import.meta.dirname, "..", "..");
	const read = (path: string) => readFileSync(join(root, path), "utf8");

	const loadedBy = (path: string, seen = new Set<string>()): Set<string> => {
		if (seen.has(path)) return seen;
		seen.add(path);
		for (const [, specifier = ""] of read(path).matchAll(
			/^(?:import|export)\s[^;]*?from\s+"([^"]+)"/gms,
		)) {
			if (specifier.startsWith("node:")) continue;
			assert.ok(
				specifier.startsWith("."),
				`${path} imports ${specifier}, which the route job never installs`,
			);
			loadedBy(
				relative(root, resolve(root, dirname(path), specifier)).replaceAll(
					"\\",
					"/",
				),
				seen,
			);
		}
		return seen;
	};
	const routed = readdirSync(join(root, ".github/workflows"))
		.map((name) => `.github/workflows/${name}`)
		.filter((path) =>
			/uses: [^\n]*\.github\/actions\/route-runner/u.test(read(path)),
		);

	it("check out every file the routing script loads", () => {
		const needed = loadedBy("scripts/ci/route-runner.mts");
		assert.deepEqual([...needed].sort(), [
			"packages/ci/core/src/pool-authorization.ts",
			"scripts/ci/cache-sync.mts",
			"scripts/ci/pool-routing.mts",
			"scripts/ci/route-runner.mts",
			"scripts/ci/runner-routing.mts",
		]);
		assert.ok(routed.length >= 6, `found ${routed.length} routed workflows`);
		for (const path of routed) {
			const lines = new Set(
				read(path)
					.split("\n")
					.map((line) => line.trim()),
			);
			for (const file of needed)
				assert.ok(lines.has(file), `${path} does not sparse-checkout ${file}`);
		}
	});

	it("check out the committed routing policy", () => {
		for (const path of routed)
			assert.ok(
				read(path)
					.split("\n")
					.some((line) => line.trim() === RUNNER_ROUTING_PATH),
				`${path} does not sparse-checkout ${RUNNER_ROUTING_PATH}`,
			);
	});

	it("offer a dispatch's route as a choice", () => {
		const ci = read(".github/workflows/hobo-ci.yml");
		assert.match(
			ci,
			/ {6}route:\n {8}description: .*\n {8}type: choice\n {8}options: \[auto, fleet, local, github\]\n/,
		);
		assert.equal(ci.split("route: ${{ inputs.route || 'auto' }}").length, 3);
	});

	it("hand the routing step nothing about routing but what the run chose", () => {
		const action = read(".github/actions/route-runner/action.yml");
		for (const path of [".github/actions/route-runner/action.yml", ...routed])
			assert.doesNotMatch(
				read(path),
				/fleet-state|fleet-capacity|vars\.HOBO_CI_|HOBO_CI_(ROUTE|TRUNK_RUNNER|LOCAL_RUNNER|INCLUDE_OWN_RUN|ATTESTED|FLEET_)|local-runner:|trunk-runner:|max-wait-seconds:|max-queued:/,
				path,
			);
		assert.match(action, /scripts\/ci\/route-runner\.mts/);
	});
});
