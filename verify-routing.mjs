import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";

if (process.argv.length !== 3)
	throw Error("Expected the path to a built HoBo checkout");
const base = pathToFileURL(
	resolve(process.argv[2], "packages/internal/providers/ci/gh-actions/dist") +
		"/",
);
const sdk = (file) => import(new URL(file, base));
const { selectProvider, routeProvider } = await sdk("provider-routing.js");
const { buildRunnerIntegration } = await sdk("runner-integrations.js");
const { parseProviderSettings, updateProviderSettings } = await sdk(
	"provider-settings.js",
);
const { compileHostedWorkflow } = await sdk("hosted-workflow.js");
const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const receipt = JSON.parse(read("receipt.json"));
const src = read(".hobo/probe.yml");
const machine = JSON.parse(read(".hobo/ci.json")).machine;
const repo = receipt.repository.full_name;
const { id, head_sha: sha } = receipt.workflow_run;
const rid = receipt.repository.id;

function combinations(...sets) {
	return sets.reduce(
		(rows, values) =>
			rows.flatMap((row) => values.map((value) => [...row, value])),
		[[]],
	);
}
const boundary = (limit) => [
	[1, true],
	[limit, true],
	[limit + 1, false],
	[0, false],
	[4097, false],
];
const discovery = ["skip", "probe"];

function checkCatalog() {
	const sizes = [
		[2, 8],
		[4, 16],
		[8, 32],
		[16, 64],
		[32, 128],
	];
	let cases = 0,
		eligible = 0,
		count = 0;
	const bool = [false, true];
	const policies = combinations(bool, bool, bool, bool, [
		"User",
		"Organization",
	]);
	for (const [cpu, gb] of sizes) {
		const requests = combinations(
			boundary(cpu),
			boundary(gb),
			["linux-x64", "linux-arm64", "macos-arm64"],
			discovery,
		);
		const suffixes = cpu === 2 ? ["", "-2vcpu"] : ["-" + cpu + "vcpu"];
		for (const [base, suffix] of combinations(["jog", "jog-max"], suffixes)) {
			const label = base + suffix;
			count++;
			for (const [enabled, allowed, selected, priv, type] of policies) {
				const integration = {
					...buildRunnerIntegration("jog", { runsOn: [label] }),
					enabled,
				};
				const settings = updateProviderSettings(
					parseProviderSettings(),
					JSON.stringify({
						integration,
						routing: {
							priority: 1,
							repositoryIds: [rid],
							publicRepositories: allowed,
						},
					}),
				);
				const run = {
					id,
					repository: {
						id: selected ? rid : rid + 1,
						private: priv,
						owner: { type },
					},
				};
				for (const [
					[vcpus, fits],
					[memory, mem],
					platform,
					unknown,
				] of requests) {
					const expected =
						enabled &&
						selected &&
						(priv || allowed) &&
						fits &&
						mem &&
						platform === "linux-x64";

					const result = selectProvider(
						settings,
						run,
						repo,
						new URLSearchParams({
							unknown,
							platform,
							vcpus: String(vcpus),
							"memory-gb": String(memory),
						}),
					);
					assert.equal(
						!!result,
						expected,
						JSON.stringify({
							label,
							enabled,
							allowed,
							selected,
							priv,
							type,
							vcpus,
							memory,
							platform,
							result,
						}),
					);
					if (result) {
						eligible++;
						assert.equal(result.runner, label);
						assert.equal(result.probe, false);
					}
					cases++;
				}
			}
		}
	}
	assert.deepEqual(
		{ count, cases, eligible },
		{ count: 12, cases: 57_600, eligible: 576 },
	);
	console.log({ count, cases, eligible, denied: cases - eligible });
}
async function checkAdmission() {
	const origin = "https://relay.example";
	const path = origin + "/ci/providers/route";

	const account = "owner";
	const settings = (allowed) =>
		JSON.stringify(
			updateProviderSettings(
				parseProviderSettings(),
				JSON.stringify({
					integration: { ...buildRunnerIntegration("jog"), enabled: true },
					routing: {
						repositoryIds: [receipt.repository.id],
						priority: 1,
						publicRepositories: allowed,
					},
				}),
			),
		);
	const bodies = [settings(false), settings(true)];
	let total = 0,
		accepted = 0;
	for (const [label, gb, unknown] of combinations(
		["hobo", "hobo@jog", "hobo@blacksmith"],
		[7, 9],
		discovery,
	)) {
		const wf = compileHostedWorkflow(
			src.replace("runs-on: hobo", "runs-on: " + label),
			origin,
			{
				requirements: {
					labels: { ...machine.requirements.labels, memoryGb: String(gb) },
				},
				unknown,
			},
		);
		const { jobs } = parse(wf);
		assert.deepEqual(jobs.payload.needs, ["hobo_payload"]);
		assert.equal(
			jobs.payload["runs-on"],
			"${{ needs.hobo_payload.outputs.runner }}",
		);
		const step = jobs.hobo_payload.steps[0];
		for (let mask = 0; mask < 1024; mask++) {
			const fault = (bit) => Boolean(mask & (1 << bit));
			const terminal = fault(0),
				differentHead = fault(1),
				differentRepo = fault(2),
				differentRun = fault(3),
				differentAttempt = fault(4),
				differentCommit = fault(5),
				unverified = fault(6),
				disallowed = fault(7),
				unhealthy = fault(8),
				full = fault(9);

			const configuration = {
				connections: [
					{
						repositoryId: rid,
						repository: repo,
						accountId: account,
						installationId: 101,
					},
				],
				accounts: [{ id: account, offers: [] }],
			};
			const run = {
				id,
				run_attempt: 1,
				event: "push",
				status: terminal ? "completed" : "in_progress",
				head_sha: sha,
				repository: { id: rid, private: false, owner: { type: "User" } },
				head_repository: { id: differentHead ? 0 : rid },
			};
			const claims = {
				repository: repo,
				repository_id: String(differentRepo ? rid + 1 : rid),
				run_id: String(differentRun ? id + 1 : id),
				run_attempt: differentAttempt ? "2" : "1",
				event_name: "push",
				sha: differentCommit ? "b".repeat(40) : sha,
			};
			const outputs = {};
			let recorded = 0,
				responses = 0;
			const go = async (url, options) => {
				responses++;
				assert.equal(url.origin, origin);
				return routeProvider(
					new Request(url, options),
					{ verify: async () => (unverified ? undefined : claims) },
					{ request: async () => Response.json(run) },
					{
						read: async () => ({
							body: bodies[Number(!disallowed)],
							version: "1",
						}),
					},
					async () => configuration,
					undefined,
					{
						standing: async () => () =>
							unhealthy
								? {
										reason: "provider_unhealthy",
										detail: "recent failures",
									}
								: full
									? { reason: "offer_full", detail: "no slot" }
									: undefined,
						chosen: async () => {
							recorded++;
						},
					},
				);
			};
			let ok = false;
			try {
				await runInNewContext("(async()=>{" + step.with.script + "})()", {
					process: { env: step.env },
					URL,
					AbortSignal,
					fetch: go,
					core: {
						getIDToken: async (aud) => {
							assert.equal(aud, path);
							return "test";
						},
						setOutput: (key, value) => (outputs[key] = value),
					},
				});
				ok = true;
				accepted++;
			} catch (e) {
				assert.match(e.message, /^HoBo routing failed/);
			}
			total++;
			assert.equal(responses, 1);
			assert.equal(ok, mask === 0 && gb === 7 && label !== "hobo@blacksmith");
			assert.equal(recorded, Number(ok));
			assert.deepEqual(outputs, ok ? { runner: "jog", probe: "false" } : {});
		}
	}
	assert.deepEqual({ total, accepted }, { total: 12_288, accepted: 4 });
	console.log({ total, accepted, denied: total - accepted });
}
checkCatalog();
await checkAdmission();
