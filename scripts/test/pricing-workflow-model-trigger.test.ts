import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import fc from "fast-check";
import { asList, asObject, asText } from "../ci/attestation.mts";
import { matchesAny } from "../ci/ci-lanes.mts";
import {
	integrationProjects,
	isolatedPricingInstallDirs,
	pricingInstallDirs,
	validationFilters,
} from "../ci/pricing-check.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

type PullRequestLane = Readonly<{
	events: readonly string[];
	paths: readonly string[];
	needs: Readonly<Record<string, boolean>>;
}>;

function pricingLane(id: string): PullRequestLane & { script: string } {
	const lane = JSON.parse(
		readFileSync(`scripts/ci/lanes/${id}.json`, "utf8"),
	) as PullRequestLane;
	assert.deepEqual(
		lane.events,
		[id === "pricing-models" ? "workflow_dispatch" : "pull_request"],
		id,
	);
	return {
		events: lane.events,
		paths: lane.paths,
		needs: lane.needs,
		script: readFileSync(`scripts/ci/lanes/${id}.sh`, "utf8"),
	};
}

function laneCommands(script: string): string[] {
	return script
		.replace(/\\\n\s*/gu, " ")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"));
}

const pricingLanes = ["pricing-gate", "pricing-models", "aws-emulator"].map(
	pricingLane,
);

it("scopes isolated pricing installs and falls back for unknown, shared and affected graphs", () => {
	const files = ["scripts/ci/ci-lanes.mts"];
	for (const id of ["pricing-gate:0/2", "pricing-gate:1/2"]) {
		const dirs = isolatedPricingInstallDirs(id, files);
		assert.ok(dirs);
		assert.ok(dirs.includes("./packages/internal/providers/iac/alchemy-rivet"));
		assert.ok(!dirs.includes("./apps/site"));
		for (const changed of [
			null,
			[],
			["packages/internal/providers/iac/alchemy/src/index.ts"],
			["package.json"],
			["pnpm-lock.yaml"],
			["turbo.json"],
		])
			assert.equal(isolatedPricingInstallDirs(id, changed), undefined);
	}
	assert.equal(
		isolatedPricingInstallDirs("pricing-gate:2/3", files),
		undefined,
	);
});

it("builds the broker and its dependencies before the Alchemy integration", () => {
	const dir = mkdtempSync(join(tmpdir(), "pricing-integration-build-"));
	try {
		const log = join(dir, "calls");
		for (const command of ["node", "pnpm"]) {
			writeFileSync(
				join(dir, command),
				`#!/bin/bash\nif [[ "$*" == *"--targets" ]]; then exec "$REAL_NODE" "$@"; fi\nprintf '%s %s\\n' '${command}' "$*" >> "$CALL_LOG"\n`,
				{ mode: 0o755 },
			);
		}
		const result = spawnSync("bash", ["scripts/ci/lanes/pricing-gate.sh"], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${dir}:${process.env.PATH}`,
				CALL_LOG: log,
				REAL_NODE: process.execPath,
				LANE_SHARD: "0",
				LANE_SHARDS: "2",
				EVENT_NAME: "",
				CI_BASE: "",
			},
		});
		assert.equal(result.status, 0, result.stderr);
		const calls = readFileSync(log, "utf8").trim().split("\n");
		const build = calls.findIndex((call) =>
			call.includes("turbo run build --filter @hobo/control-plane"),
		);
		const integration = calls.findIndex((call) =>
			call.includes("vitest run test/iac-alchemy-integration.test.ts"),
		);
		assert.ok(build >= 0 && build < integration);
		assert.match(calls[build] ?? "", /--filter @hobo\/economics-broker/u);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("keeps both Turbo phases serial when pricing cache evidence is missing", () => {
	const dir = mkdtempSync(join(tmpdir(), "pricing-fallback-"));
	try {
		const log = join(dir, "calls");
		writeFileSync(
			join(dir, "pnpm"),
			`#!/bin/bash
if [[ "$*" == *"--dry=json"* ]]; then
 echo '{"tasks":[{"task":"build","taskId":"@hobo/economics-pricing#build","dependencies":[]}]}'
else
 echo "$*" >> "$CALL_LOG"
fi
`,
			{ mode: 0o755 },
		);
		const result = spawnSync(
			process.execPath,
			[
				"scripts/ci/pricing-check.mts",
				"--validation",
				"--filter=@hobo/economics-pricing",
			],
			{
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${dir}:${process.env.PATH}`,
					CALL_LOG: log,
					HOBO_TEST_MAX_WORKERS: "4",
				},
			},
		);
		assert.equal(result.status, 0, result.stderr);
		const calls = readFileSync(log, "utf8").trim().split("\n");
		assert.equal(calls.length, 2);
		assert.match(calls[0] ?? "", /--filter=@hobo\/control-plane/u);
		assert.match(calls[1] ?? "", /run build test/u);
		for (const call of calls) assert.ok(call.includes("--concurrency=1"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("runs cold pricing with exact exclusions and gates integration on success", () => {
	const dir = mkdtempSync(join(tmpdir(), "pricing-cold-"));
	try {
		const log = join(dir, "calls");
		for (const command of ["node", "pnpm"])
			writeFileSync(
				join(dir, command),
				`#!/bin/bash
printf '%s\\n' "$*" >> "$CALL_LOG"
if [[ "$*" == *"--targets" ]]; then exec "$REAL_NODE" "$@"; fi
if [[ "$*" == *"--validation"* ]]; then exit "$STATUS"; fi
`,
				{ mode: 0o755 },
			);
		for (const status of [0, 1]) {
			writeFileSync(log, "");
			const result = spawnSync("bash", ["scripts/ci/lanes/pricing-gate.sh"], {
				encoding: "utf8",
				env: {
					...process.env,
					PATH: `${dir}:${process.env.PATH}`,
					LANE_SHARD: "0",
					LANE_SHARDS: "2",
					CI_BASE: "",
					EVENT_NAME: "pull_request",
					HOBO_CI_BATCH_BUILD: "1",
					HOBO_PRICING_EXCLUSIONS: "--filter=!@hobo/runtime-core",
					CALL_LOG: log,
					REAL_NODE: process.execPath,
					STATUS: String(status),
				},
			});
			assert.equal(result.status, status, result.stderr);
			const calls = readFileSync(log, "utf8").split("\n");
			const pricing = calls.filter((line) => line.includes("--validation"));
			assert.equal(pricing.length, 1);
			assert.ok(pricing[0]?.includes("--filter=@hobo/runtime-rivet"));
			assert.ok(pricing[0]?.endsWith("--filter=!@hobo/runtime-core"));
			assert.ok(!calls.some((line) => line.includes("turbo run build")));
			assert.equal(
				calls.some((line) => line.includes("iac-alchemy-integration.test.ts")),
				status === 0,
			);
			assert.equal(
				calls.some((line) => line.includes("wit:check")),
				status === 0,
			);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("shares the Rivet preparation and fails the pricing lane if a shard fails", () => {
	const dir = mkdtempSync(join(tmpdir(), "pricing-rivet-workers-"));
	try {
		const log = join(dir, "calls");
		const bin = join(dir, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "pnpm"),
			`#!/bin/bash
if [[ "\${!#}" == --dry=json ]]; then
  echo '{"tasks":[{"task":"build","taskId":"@hobo/iac-alchemy-rivet#build"}]}'
  exit 0
fi
if [[ "$1" == exec ]]; then
  [[ "$*" == *'@hobo/iac-alchemy-rivet#build'* ]] || exit 8
  exit "$PREPARE_STATUS"
fi
if [[ "\${!#}" == pretest ]]; then
  [[ "$TURBO_HASH" == prepared ]] || exit 9
  printf 'prepare\n' >> "$CALL_LOG"
  exit 0
fi
[[ -d "$TMPDIR" ]] || exit 8
[[ "$HOBO_TEST_MAX_WORKERS" == 1 ]] || exit 10
grep -qx prepare "$CALL_LOG" || exit 9
printf '%s\t%s\n' "\${!#}" "$TMPDIR" >> "$CALL_LOG"
[[ "\${!#}" != "$FAILED_SHARD" ]]
`,
			{ mode: 0o755 },
		);
		fc.assert(
			fc.property(
				fc.integer({ min: 2, max: 6 }),
				fc.boolean(),
				fc.boolean(),
				(workers, prepareFails, shardFails) => {
					const count = Math.min(workers, 4);
					const shards = Array.from(
						{ length: count },
						(_, index) => `--shard=${index + 1}/${count}`,
					);
					writeFileSync(log, "");
					const result = spawnSync(
						"bash",
						["scripts/ci/lanes/pricing-gate.sh"],
						{
							encoding: "utf8",
							timeout: 5_000,
							env: {
								...process.env,
								PATH: `${bin}:${process.env.PATH}`,
								TMPDIR: dir,
								LANE_TMP: dir,
								LANE_SHARD: "1",
								LANE_SHARDS: "2",
								HOBO_TEST_MAX_WORKERS: String(workers),
								CALL_LOG: log,
								PREPARE_STATUS: prepareFails ? "7" : "0",
								FAILED_SHARD: shardFails ? shards[0] : "",
							},
						},
					);
					assert.equal(
						result.status,
						prepareFails ? 7 : shardFails ? 1 : 0,
						result.stderr,
					);
					const [prepare, ...calls] = readFileSync(log, "utf8")
						.trim()
						.split("\n");
					assert.equal(prepare, prepareFails ? "" : "prepare");
					assert.deepEqual(
						calls.map((call) => call.split("\t")[0]).sort(),
						prepareFails ? [] : shards,
					);
					assert.equal(
						new Set(calls.map((call) => call.split("\t")[1])).size,
						calls.length,
					);
				},
			),
			{ numRuns: 16, seed: 3794 },
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("partitions the production model lane exactly once and fails if a worker fails", () => {
	const script = "scripts/ci/lanes/pricing-models.sh";
	const list = readFileSync(script, "utf8")
		.split("\nmodels=(\n")[1]
		?.split("\n)\n")[0];
	assert.ok(list);
	const models = list.trim().split(/\s+/u);
	assert.equal(new Set(models).size, models.length);
	const bounds = "scripts/test/model-check.test.ts";
	const dir = mkdtempSync(join(tmpdir(), "pricing-model-workers-"));
	try {
		const bin = join(dir, "bin");
		const log = join(dir, "models.log");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "node"),
			'#!/bin/bash\nchecker="${!#}"\nprintf "%s\\t%s\\n" "$checker" "$TMPDIR" >> "$CHECKER_LOG"\n[ "$checker" != "$FAIL_MODEL" ]\n',
			{ mode: 0o755 },
		);
		const run = (shard: number, count: number, workers: number, fail = "") => {
			writeFileSync(log, "");
			const result = spawnSync("bash", [script], {
				encoding: "utf8",
				timeout: 5_000,
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					LANE_TMP: dir,
					LANE_SHARD: String(shard),
					LANE_SHARDS: String(count),
					HOBO_PRICING_MODEL_WORKERS: String(workers),
					CHECKER_LOG: log,
					FAIL_MODEL: fail,
				},
			});
			assert.ifError(result.error);
			const calls = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => line.split("\t"));
			assert.equal(new Set(calls.map((call) => call[1])).size, calls.length);
			return {
				status: result.status,
				checkers: calls.map((call) => call[0]).sort(),
			};
		};
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 8 }),
				fc.integer({ min: 1, max: 4 }),
				fc.nat(100),
				(count, workers, seed) => {
					const shard = seed % count;
					const expected = models.filter((_, index) => index % count === shard);
					if (shard === 0) expected.push(bounds);
					assert.deepEqual(run(shard, count, workers), {
						status: 0,
						checkers: expected.sort(),
					});
				},
			),
			{ numRuns: 16, seed: 3794 },
		);
		const failure = run(0, 4, 4, bounds);
		assert.equal(failure.status, 123);
		assert.ok(failure.checkers.length > 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("routes Alchemy contract implementations to their integration gates without widening unit-only changes", () => {
	for (const id of [
		"pricing-gate",
		"aws-emulator",
		"cloudflare-container",
		"cloudflare-workerd",
	]) {
		const paths = pricingLane(id).paths;
		const owner = "packages/internal/providers/iac/alchemy-contracts";
		for (const input of [
			"src/errors.ts",
			"src/bindle-contract.ts",
			"tsconfig.json",
			"package.json",
		]) {
			assert.ok(
				matchesAny(`${owner}/${input}`, paths),
				`${id} misses ${input}`,
			);
		}
		assert.ok(!matchesAny(`${owner}/test/support-report.test.ts`, paths), id);
	}
});

it("covers shared product changes without redundant or retired push filters", () => {
	for (const name of [
		"aws-emulator",
		"cloudflare-container",
		"cloudflare-workerd",
		"pricing-ci",
	]) {
		const doc = workflowDocument(
			readFileSync(`.github/workflows/${name}.yml`, "utf8"),
		);
		const patterns = asList(asObject(asObject(doc.on)?.push)?.paths)?.map(
			asText,
		);
		assert.ok(
			patterns?.every(
				(pattern): pattern is string => asText(pattern) !== undefined,
			),
		);
		for (const path of [
			"packages/internal/core/kernel/src/index.ts",
			"packages/internal/core/control-plane/src/index.ts",
			"packages/internal/economics/broker/test/pricing-authorization.test.ts",
		]) {
			assert.ok(matchesAny(path, patterns), `${name}: ${path}`);
		}
		assert.ok(!matchesAny("media/package.json", patterns));
		for (const glob of patterns.filter((pattern) => pattern.endsWith("/**"))) {
			assert.ok(
				!patterns.some(
					(other) => other !== glob && other.startsWith(glob.slice(0, -2)),
				),
				`${name}: ${glob}`,
			);
		}
	}
});

it("links pricing test prerequisites beyond the build graph and widens unknown filters", () => {
	const dirs = pricingInstallDirs(
		"--filter=@hobo/economics-pricing --filter=@hobo/testing-conformance",
	);
	assert.ok(dirs);
	for (const path of [
		".",
		"./packages/internal/providers/ci/gh-actions",
		"./packages/internal/providers/data/node-sqlite",
		"./packages/internal/runtime/wasm",
		"./packages/internal/providers/iac/alchemy-rivet",
		"./external/ts-autocode/packages/training",
	])
		assert.ok(dirs.includes(path), path);
	assert.ok(!dirs.includes("./apps/cli"));
	for (const filters of [
		"",
		"--filter=*",
		"--filter=@hobo/unknown-suite",
		"--filter=@hobo/core --prod",
	])
		assert.equal(pricingInstallDirs(filters), undefined);
});

it("keeps the pricing models manual and affected product suites automatic", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/pricing-ci.yml", "utf8"),
	);
	const events = asObject(workflow.on);
	const push = asObject(events?.push);
	assert.equal(events?.pull_request, undefined);
	assert.equal(events?.merge_group, undefined);
	assert.ok(push);
	assert.deepEqual(asList(push.branches), ["main"]);
	const pushPatterns = asList(push.paths)?.map(asText);
	assert.ok(pushPatterns?.every((pattern) => pattern !== undefined));
	const manualModels = pricingLane("pricing-models").paths;
	const productPatterns = [
		pushPatterns as string[],
		pricingLane("pricing-gate").paths,
	];
	for (const patterns of productPatterns) {
		for (const path of [
			"scripts/ci/lanes/pricing-gate.sh",
			"scripts/ci/cli-shard-by-duration.ts",
			"scripts/ci/rivet-shard-seconds.json",
			"scripts/ci/rivet-vitest-shard.config.ts",
		])
			assert.ok(matchesAny(path, patterns), path);
		assert.ok(
			matchesAny(
				"packages/internal/runtime/wasm/test/wasmtime-global-setup.ts",
				patterns,
			),
		);
	}
	const isProofInput = (path: string) =>
		/\/model\/(?:[^/]+\.(?:cfg|tla)|check-[^/]+\.mts)$/u.test(path) ||
		[
			"scripts/checks/iac-models.ts",
			"scripts/checks/durable-topic-model.ts",
			"scripts/lib/model-check.mts",
			"scripts/test/model-check.test.ts",
			"scripts/test/pricing-workflow-model-trigger.test.ts",
		].includes(path);
	for (const patterns of [manualModels, ...productPatterns]) {
		for (const path of [
			"packages/internal/economics/pricing/model/IacDestroyPricing.tla",
			"packages/internal/economics/pricing/model/IacFixedPricing.tla",
			"packages/internal/economics/pricing/model/IacPricingScope.tla",
			"packages/internal/economics/pricing/src/quote.ts",
			"packages/internal/economics/pricing/src/fixed-charge-coverage.ts",
			"packages/internal/economics/broker/model/IacBudget.tla",
			"packages/internal/economics/broker/model/IacFinancialExpectation.tla",
			"packages/internal/economics/broker/model/IacFinancialExpectation.cfg",
			"packages/internal/economics/broker/model/CatalogPricing.tla",
			"packages/internal/economics/broker/model/CatalogPricing.cfg",
			"packages/internal/economics/broker/model/check-catalog-pricing.mts",
			"packages/internal/economics/broker/model/QuotedCatalog.tla",
			"packages/internal/economics/broker/model/QuotedCatalog.cfg",
			"packages/internal/economics/broker/model/check-quoted-catalog.mts",
			"packages/internal/economics/broker/model/YardUnpricedQuote.tla",
			"packages/internal/economics/broker/model/YardUnpricedQuote.cfg",
			"packages/internal/economics/broker/model/check-yard-unpriced-quote.mts",
			"packages/internal/economics/broker/model/YardQuoteEnumeration.tla",
			"packages/internal/economics/broker/model/YardQuoteEnumeration.cfg",
			"packages/internal/economics/broker/model/check-yard-quote-enumeration.mts",
			"packages/internal/economics/broker/model/YardQuoteSearch.tla",
			"packages/internal/economics/broker/model/YardQuoteSearch.cfg",
			"packages/internal/economics/broker/model/check-yard-quote-search.mts",
			"packages/internal/manifest/provider/model/ManifestPricingSnapshot.tla",
			"packages/internal/manifest/provider/model/ManifestPricingSnapshot.cfg",
			"packages/internal/manifest/provider/model/check-manifest-pricing-snapshot.mts",
			"packages/internal/economics/broker/model/IacPricedReceipt.tla",
			"packages/internal/economics/broker/model/IacPricedReceipt.cfg",
			"packages/internal/economics/broker/src/iac-target.ts",
			"packages/internal/economics/backend-routing/src/index.ts",
			"packages/internal/core/control-plane/model/IacTransitions.tla",
			"packages/internal/core/control-plane/model/CatalogRoutingDisclosure.tla",
			"packages/internal/core/control-plane/model/CatalogRoutingDisclosure.cfg",
			"packages/internal/core/control-plane/model/check-catalog-routing-disclosure.mts",
			"packages/internal/core/control-plane/src/orchestrator/recovery.ts",
			"packages/internal/core/kernel/model/JobSubmission.tla",
			"packages/internal/core/kernel/model/JobSubmission.cfg",
			"packages/internal/core/kernel/model/check-job-submission.mts",
			"packages/internal/core/kernel/src/ports/job.ts",
			"packages/internal/core/kernel/src/ports/durable-messaging.ts",
			"packages/internal/core/kernel/test/durable-messaging-model.test.ts",
			"packages/internal/runtime/core/src/durable-messaging-host.ts",
			"packages/internal/runtime/core/model/SchedulerOutcome.tla",
			"packages/internal/runtime/core/model/SchedulerOutcome.cfg",
			"packages/internal/runtime/core/model/check-scheduler-outcome.mts",
			"packages/internal/runtime/core/model/check-job-wit-host.mts",
			"packages/internal/runtime/core/model/check-bindle-job-grants.mts",
			"packages/internal/runtime/core/model/check-bindle-schedule-grants.mts",
			"packages/internal/providers/runtime/rivet/model/SchedulerReservation.tla",
			"packages/internal/providers/runtime/rivet/model/SchedulerReservation.cfg",
			"packages/internal/providers/runtime/rivet/model/check-scheduler-reservation.mts",
			"packages/internal/providers/runtime/rivet/model/check-rivet-calendar-schedule.mts",
			"packages/internal/providers/runtime/rivet/model/CalendarSchedule.tla",
			"packages/internal/providers/runtime/rivet/model/CalendarSchedule.cfg",
			"packages/internal/providers/runtime/rivet/model/check-calendar-schedule.mts",
			"packages/internal/providers/runtime/rivet/model/JobReservation.tla",
			"packages/internal/providers/runtime/rivet/model/JobReservation.cfg",
			"packages/internal/providers/runtime/rivet/model/check-job-reservation.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleSchedulerMapping.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleSchedulerMapping.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-scheduler-mapping.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleJobMapping.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleJobMapping.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-job-mapping.mts",
			"packages/internal/runtime/core/test/durable-messaging-async-component.test.ts",
			"packages/internal/providers/runtime/rivet/src/distributed-journal.ts",
			"packages/internal/providers/runtime/rivet/test/distributed-journal.test.ts",
			"packages/internal/runtime/core/model/DurableTopic.tla",
			"packages/internal/runtime/core/model/DurableTopic.cfg",
			"packages/internal/runtime/core/model/DeclaredTopics.tla",
			"packages/internal/runtime/core/model/DeclaredTopics.cfg",
			"packages/internal/runtime/core/model/AtomicTopicBus.tla",
			"packages/internal/runtime/core/model/AtomicTopicBus.cfg",
			"packages/internal/runtime/core/model/check-atomic-topic-bus.mts",
			"packages/internal/runtime/core/model/TopicProvisioning.tla",
			"packages/internal/runtime/core/model/TopicProvisioning.cfg",
			"packages/internal/runtime/core/model/check-topic-provisioning.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/RivetDocumentBinding.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/RivetDocumentBinding.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-rivet-document-binding.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/RivetKvBinding.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/RivetKvBinding.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-rivet-kv-binding.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/RivetMessagingBudget.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/RivetMessagingBudget.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleComposedMapping.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleComposedMapping.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-composed-mapping.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleMessagingMapping.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleMessagingMapping.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleTopicMapping.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/BindleTopicMapping.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-topic-mapping.mts",
			"packages/internal/data/core/model/DocumentRecordScope.tla",
			"packages/internal/data/core/model/DocumentRecordScope.cfg",
			"packages/internal/data/core/model/check-document-record-scope.mts",
			"packages/internal/data/core/model/BindleDocumentGrants.tla",
			"packages/internal/data/core/model/BindleDocumentGrants.cfg",
			"packages/internal/data/core/model/check-bindle-document-grants.mts",
			"packages/internal/data/sqlite/model/SqliteAuthorityCapacity.tla",
			"packages/internal/data/sqlite/model/SqliteAuthorityCapacity.cfg",
			"packages/internal/data/sqlite/model/check-sqlite-authority-capacity.mts",
			"packages/internal/data/sqlite/model/SqliteDocumentExecutor.tla",
			"packages/internal/data/sqlite/model/SqliteDocumentExecutor.cfg",
			"packages/internal/data/sqlite/model/check-sqlite-document-executor.mts",
			"packages/internal/data/core/model/AtomicDocumentEngine.tla",
			"packages/internal/data/core/model/AtomicDocumentEngine.cfg",
			"packages/internal/data/sqlite/model/check-sqlite-document-executor.mts",
			"packages/internal/data/core/model/check-atomic-document-engine.mts",
			"packages/internal/runtime/core/model/TopicPolicy.tla",
			"packages/internal/runtime/core/model/TopicPolicy.cfg",
			"packages/internal/runtime/core/model/BindleTopicGrants.tla",
			"packages/internal/runtime/core/model/BindleTopicGrants.cfg",
			"packages/internal/runtime/core/model/TopicJournal.tla",
			"packages/internal/runtime/core/model/TopicJournal.cfg",
			"packages/internal/runtime/core/model/check-topic-journal.mts",
			"packages/internal/runtime/core/model/AtomicTopicJournal.tla",
			"packages/internal/runtime/core/model/AtomicTopicJournal.cfg",
			"packages/internal/runtime/core/model/check-atomic-topic-journal.mts",
			"packages/internal/runtime/core/model/AtomicTopicDeadLetter.tla",
			"packages/internal/runtime/core/model/AtomicTopicDeadLetter.cfg",
			"packages/internal/runtime/core/model/check-atomic-topic-dead-letter.mts",
			"packages/internal/runtime/core/model/BindleTopicClient.tla",
			"packages/internal/runtime/core/model/BindleTopicClient.cfg",
			"packages/internal/runtime/core/model/check-topic-policy.mts",
			"scripts/checks/durable-topic-model.ts",
			"packages/internal/testing/conformance/src/durable-messaging-conformance.ts",
			"packages/internal/testing/conformance/test/durable-messaging-conformance.test.ts",
			"packages/internal/runtime/wit/wit/deps/hobo-durable-messaging/hobo-durable-messaging.wit",
			"packages/internal/providers/iac/alchemy/model/AwsTopicSubscriptionBinding.tla",
			"packages/internal/providers/iac/alchemy/model/AwsTopicSubscriptionBinding.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-topic-subscription-binding.mts",
			"packages/internal/providers/iac/alchemy/model/AwsHttpDocumentBinding.tla",
			"packages/internal/providers/iac/alchemy/model/AwsHttpDocumentBinding.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-http-document-binding.mts",
			"packages/internal/providers/iac/alchemy/model/AwsJobDependency.tla",
			"packages/internal/providers/iac/alchemy/model/AwsJobDependency.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-job-dependency.mts",
			"packages/internal/providers/iac/alchemy/model/AwsBatchJobSources.tla",
			"packages/internal/providers/iac/alchemy/model/AwsBatchJobSources.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-batch-job-sources.mts",
			"packages/internal/providers/iac/alchemy/model/AwsBatchJobSource.tla",
			"packages/internal/providers/iac/alchemy/model/AwsBatchJobSource.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-batch-job-source.mts",
			"packages/internal/providers/iac/alchemy/model/AwsHttpJobBinding.tla",
			"packages/internal/providers/iac/alchemy/model/AwsHttpJobBinding.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-http-job-binding.mts",
			"packages/internal/providers/iac/alchemy/model/DependencyGroups.tla",
			"packages/internal/providers/iac/alchemy/model/DependencyGroups.cfg",
			"packages/internal/providers/iac/alchemy/model/check-dependency-groups.mts",
			"packages/internal/providers/iac/alchemy/model/AwsDocumentRetry.tla",
			"packages/internal/providers/iac/alchemy/model/AwsDocumentRetry.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-document-retry.mts",
			"packages/internal/providers/iac/alchemy/model/AwsHttpTopicBinding.tla",
			"packages/internal/providers/iac/alchemy/model/AwsHttpTopicBinding.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-http-topic-binding.mts",
			"packages/internal/providers/iac/alchemy/model/AwsSharedTopicBinding.tla",
			"packages/internal/providers/iac/alchemy/model/AwsSharedTopicBinding.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-shared-topic-binding.mts",
			"packages/internal/providers/iac/alchemy/model/AwsTopicComponentRouting.tla",
			"packages/internal/providers/iac/alchemy/model/AwsTopicComponentRouting.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-topic-component-routing.mts",
			"packages/internal/runtime/core/model/TopicHostComposition.tla",
			"packages/internal/runtime/core/model/TopicHostComposition.cfg",
			"packages/internal/runtime/core/model/check-topic-host-composition.mts",
			"packages/internal/runtime/core/model/NotificationWitHost.tla",
			"packages/internal/runtime/core/model/NotificationWitHost.cfg",
			"packages/internal/runtime/core/model/check-notification-wit-host.mts",
			"packages/internal/providers/iac/alchemy/model/AwsViteMapping.tla",
			"packages/internal/providers/iac/alchemy/test/run-official-aws-emulator.mts",
			"packages/internal/providers/iac/alchemy/model/AwsViteMapping.cfg",
			"packages/internal/providers/iac/alchemy/model/HttpUiMapping.tla",
			"packages/internal/providers/iac/alchemy/model/HttpUiMapping.cfg",
			"packages/internal/providers/iac/alchemy/model/check-http-ui-mapping.mts",
			"packages/internal/providers/iac/alchemy/model/check-aws-vite.mts",
			"packages/internal/providers/iac/alchemy/model/AwsStaticSchedule.tla",
			"packages/internal/providers/iac/alchemy/model/AwsRolloutStrategy.tla",
			"packages/internal/providers/iac/alchemy/model/AwsRolloutStrategy.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-rollout-strategy.mts",
			"packages/internal/providers/cloud/cloudflare-yard/model/NotificationDispatch.tla",
			"packages/internal/providers/cloud/cloudflare-yard/model/NotificationDispatch.cfg",
			"packages/internal/providers/cloud/cloudflare-yard/model/check-notification-dispatch.mts",
			"packages/internal/providers/iac/alchemy/model/CloudflareD1Queue.tla",
			"packages/internal/providers/iac/alchemy/model/CloudflareD1Queue.cfg",
			"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-queue.mts",
			"packages/internal/providers/iac/alchemy/model/CloudflareD1DocumentBatch.tla",
			"packages/internal/providers/iac/alchemy/model/CloudflareD1DocumentBatch.cfg",
			"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-batch.mts",
			"packages/internal/providers/iac/alchemy/model/CloudflareD1DocumentInit.tla",
			"packages/internal/providers/iac/alchemy/model/CloudflareD1DocumentInit.cfg",
			"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-init.mts",
			"packages/internal/providers/iac/alchemy/model/CloudflareD1DocumentVerifier.tla",
			"packages/internal/providers/iac/alchemy/model/CloudflareD1DocumentVerifier.cfg",
			"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-verifier.mts",
			"packages/internal/providers/iac/alchemy/model/CloudflareScheduleBinding.tla",
			"packages/internal/providers/iac/alchemy/model/CloudflareScheduleBinding.cfg",
			"packages/internal/providers/iac/alchemy/model/check-cloudflare-schedule-binding.mts",
			"packages/internal/providers/iac/alchemy/model/TopicBusPartitions.tla",
			"packages/internal/providers/iac/alchemy/model/TopicBusPartitions.cfg",
			"packages/internal/providers/iac/alchemy/model/check-topic-bus-partitions.mts",
			"packages/internal/providers/iac/alchemy/model/CloudflareMessagingRequests.tla",
			"packages/internal/providers/iac/alchemy/model/CloudflareMessagingRequests.cfg",
			"packages/internal/providers/iac/alchemy/model/check-cloudflare-messaging-requests.mts",
			"packages/internal/providers/iac/alchemy/model/CloudflareContainerMapping.tla",
			"packages/internal/providers/iac/alchemy/model/CloudflareContainerMapping.cfg",
			"packages/internal/providers/iac/alchemy/model/check-cloudflare-container-mapping.mts",
			"packages/internal/providers/iac/alchemy/model/ContainerPorts.tla",
			"packages/internal/providers/iac/alchemy/model/ContainerPorts.cfg",
			"packages/internal/providers/iac/alchemy/model/check-container-ports.mts",
			"packages/internal/providers/iac/alchemy/model/ExistingExternal.tla",
			"packages/internal/providers/iac/alchemy/model/ExistingExternal.cfg",
			"packages/internal/providers/iac/alchemy/model/check-existing-external.mts",
			"packages/internal/providers/iac/alchemy/model/ExternalComposition.tla",
			"packages/internal/providers/iac/alchemy/model/ExternalComposition.cfg",
			"packages/internal/providers/iac/alchemy/model/check-external-composition.mts",
			"packages/internal/providers/iac/alchemy/model/BindingFinancialCoverage.tla",
			"packages/internal/providers/iac/alchemy/model/BindingFinancialCoverage.cfg",
			"packages/internal/providers/iac/alchemy/model/check-binding-financial-coverage.mts",
			"packages/internal/providers/iac/alchemy/model/BindingOwnership.tla",
			"packages/internal/providers/iac/alchemy/model/BindingOwnership.cfg",
			"packages/internal/providers/iac/alchemy/model/check-binding-ownership.mts",
			"packages/internal/providers/iac/alchemy/model/BindingFinancialRecheck.tla",
			"packages/internal/providers/iac/alchemy/model/BindingFinancialRecheck.cfg",
			"packages/internal/providers/iac/alchemy/model/check-binding-financial-recheck.mts",
			"packages/internal/providers/iac/alchemy/model/ExternalCheckCapacity.tla",
			"packages/internal/providers/iac/alchemy/model/ExternalCheckCapacity.cfg",
			"packages/internal/providers/iac/alchemy/model/check-external-check-capacity.mts",
			"packages/internal/providers/iac/alchemy/model/ExternalAdmission.tla",
			"packages/internal/providers/iac/alchemy/model/ExternalAdmission.cfg",
			"packages/internal/providers/iac/alchemy/model/check-external-admission.mts",
			"packages/internal/providers/cloud/cloudflare-yard/model/ExternalEndpointBinding.tla",
			"packages/internal/providers/cloud/cloudflare-yard/model/ExternalEndpointBinding.cfg",
			"packages/internal/providers/cloud/cloudflare-yard/model/check-external-endpoint-binding.mts",
			"packages/internal/providers/iac/alchemy/model/AwsStaticSchedule.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-static-schedule.mts",
			"packages/internal/providers/iac/alchemy/model/AwsCalendarSchedule.tla",
			"packages/internal/providers/iac/alchemy/model/AwsCalendarSchedule.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-calendar-schedule.mts",
			"packages/internal/providers/iac/alchemy/model/AwsCryptoOperation.tla",
			"packages/internal/providers/iac/alchemy/model/AwsCryptoOperation.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-crypto.mts",
			"packages/internal/providers/iac/alchemy/model/AwsGraphCapture.tla",
			"packages/internal/providers/iac/alchemy/model/AwsGraphCapture.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-graph-capture.mts",
			"packages/internal/providers/iac/alchemy/model/AwsSourceRevalidation.tla",
			"packages/internal/providers/iac/alchemy/model/AwsSourceRevalidation.cfg",
			"packages/internal/providers/iac/alchemy/model/check-aws-source-revalidation.mts",
			"packages/internal/providers/iac/alchemy/model/RuntimeEffectFence.tla",
			"packages/internal/providers/iac/alchemy/model/RuntimeEffectFence.cfg",
			"packages/internal/providers/iac/alchemy/model/check-runtime-effect-fence.mts",
			"packages/internal/providers/iac/alchemy/model/IacGrant.tla",
			"packages/internal/providers/iac/alchemy/model/SharedMapping.tla",
			"packages/internal/providers/iac/alchemy/model/SharedMapping.cfg",
			"packages/internal/providers/iac/alchemy/model/RivetQueue.tla",
			"packages/internal/providers/iac/alchemy/model/RivetQueue.cfg",
			"packages/internal/providers/iac/alchemy/model/check-rivet-queue.mts",
			"packages/internal/providers/iac/alchemy/model/RivetKv.tla",
			"packages/internal/providers/iac/alchemy/model/RivetKv.cfg",
			"packages/internal/providers/iac/alchemy/model/check-rivet-kv.mts",
			"packages/internal/providers/iac/alchemy/model/RivetHttpKv.tla",
			"packages/internal/providers/iac/alchemy/model/RivetHttpKv.cfg",
			"packages/internal/providers/iac/alchemy/model/check-rivet-http-kv.mts",
			"packages/internal/providers/iac/alchemy/model/RivetHttpQueue.tla",
			"packages/internal/providers/iac/alchemy/model/RivetHttpQueue.cfg",
			"packages/internal/providers/iac/alchemy/model/RivetNamespace.tla",
			"packages/internal/core/kernel/model/NotificationSubmission.tla",
			"packages/internal/core/kernel/model/NotificationSubmission.cfg",
			"packages/internal/core/kernel/model/check-notification-submission.mts",
			"packages/internal/core/kernel/model/MessagingSettlement.tla",
			"packages/internal/core/kernel/model/MessagingSettlement.cfg",
			"packages/internal/core/kernel/model/check-messaging-settlement.mts",
			"packages/internal/runtime/core/model/QueueActorCapacity.tla",
			"packages/internal/runtime/core/model/QueueActorCapacity.cfg",
			"packages/internal/runtime/core/model/check-queue-actor-capacity.mts",
			"packages/internal/runtime/core/model/BindleQueueHost.tla",
			"packages/internal/runtime/core/model/BindleKvGrants.tla",
			"packages/internal/runtime/core/model/BindleKvGrants.cfg",
			"packages/internal/runtime/core/model/check-bindle-kv-grants.mts",
			"packages/internal/runtime/core/model/BindleFlagScope.tla",
			"packages/internal/runtime/core/model/BindleFlagScope.cfg",
			"packages/internal/runtime/core/model/check-bindle-flag-scope.mts",
			"packages/internal/providers/cloud/cloudflare-yard/model/FlagshipTargeting.tla",
			"packages/internal/providers/cloud/cloudflare-yard/model/FlagshipTargeting.cfg",
			"packages/internal/providers/cloud/cloudflare-yard/model/check-flagship-targeting.mts",
			"packages/internal/runtime/core/model/BindleKvScope.tla",
			"packages/internal/runtime/core/model/BindleKvScope.cfg",
			"packages/internal/runtime/core/model/check-bindle-kv-scope.mts",
			"packages/internal/runtime/core/model/BindleStorageStartup.tla",
			"packages/internal/runtime/core/model/BindleStorageStartup.cfg",
			"packages/internal/runtime/core/model/NamedComponentBindings.tla",
			"packages/internal/runtime/core/model/NamedComponentBindings.cfg",
			"packages/internal/runtime/core/model/check-bindle-storage-startup.mts",
			"packages/internal/runtime/core/model/WebSocketSessions.tla",
			"packages/internal/runtime/core/model/WebSocketSessions.cfg",
			"packages/internal/runtime/core/model/check-websocket-sessions.mts",
			"packages/internal/runtime/core/model/WebSocketAdmission.tla",
			"packages/internal/runtime/core/model/WebSocketAdmission.cfg",
			"packages/internal/runtime/core/model/check-websocket-admission.mts",
			"packages/internal/runtime/core/model/WebSocketComponentStartup.tla",
			"packages/internal/runtime/core/model/WebSocketComponentStartup.cfg",
			"packages/internal/runtime/core/model/check-websocket-component-startup.mts",
			"packages/internal/runtime/core/model/WebSocketCallbackOutcome.tla",
			"packages/internal/runtime/core/model/WebSocketCallbackOutcome.cfg",
			"packages/internal/runtime/core/model/WebSocketDispatcherBound.tla",
			"packages/internal/runtime/core/model/WebSocketDispatcherBound.cfg",
			"packages/internal/runtime/core/model/WebSocketCompositionBound.tla",
			"packages/internal/runtime/core/model/WebSocketCompositionBound.cfg",
			"packages/internal/runtime/core/model/WebSocketCompositePorts.tla",
			"packages/internal/runtime/core/model/WebSocketCompositePorts.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/NativeDurableKv.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/NativeDurableKv.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/NativeWebSocketLifecycle.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/NativeWebSocketLifecycle.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/NativeWebSocketMapping.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/NativeWebSocketMapping.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/NativeWebSocketKvMapping.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/NativeWebSocketKvMapping.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-native-durable-kv.mts",
			"packages/internal/runtime/core/model/check-websocket-callback-outcome.mts",
			"packages/internal/runtime/core/src/websocket-sessions.ts",
			"packages/internal/runtime/core/model/BindleKvStartup.tla",
			"packages/internal/runtime/core/model/BindleKvStartup.cfg",
			"packages/internal/runtime/core/model/check-bindle-kv-startup.mts",
			"packages/internal/runtime/core/model/MessagingScopeStartup.tla",
			"packages/internal/runtime/core/model/MessagingScopeStartup.cfg",
			"packages/internal/runtime/core/model/check-messaging-scope-startup.mts",
			"packages/internal/runtime/core/model/BindleBucketObjects.tla",
			"packages/internal/runtime/core/model/BindleBucketObjects.cfg",
			"packages/internal/runtime/core/model/check-bindle-bucket-objects.mts",
			"packages/internal/runtime/core/model/TopicInterfaceOutcome.tla",
			"packages/internal/runtime/core/model/TopicInterfaceOutcome.cfg",
			"packages/internal/runtime/core/model/check-topic-interface-outcome.mts",
			"packages/internal/runtime/core/model/QueueInputOutcome.tla",
			"packages/internal/runtime/core/model/QueueInputOutcome.cfg",
			"packages/internal/runtime/core/model/check-queue-input-outcome.mts",
			"packages/internal/runtime/core/model/MessagingOperationTimer.tla",
			"packages/internal/runtime/core/model/MessagingOperationTimer.cfg",
			"packages/internal/runtime/core/model/check-messaging-operation-timer.mts",
			"packages/internal/runtime/core/model/ObjectWitOutcome.tla",
			"packages/internal/runtime/core/model/ObjectWitOutcome.cfg",
			"packages/internal/runtime/core/model/check-object-wit-outcome.mts",
			"packages/internal/runtime/core/model/WebSocketClose.tla",
			"packages/internal/runtime/core/model/WebSocketClose.cfg",
			"packages/internal/runtime/core/model/WebSocketCloseQueue.tla",
			"packages/internal/runtime/core/model/WebSocketCloseQueue.cfg",
			"packages/internal/runtime/core/model/check-websocket-close.mts",
			"packages/internal/runtime/core/model/WebSocketConnect.tla",
			"packages/internal/runtime/core/model/WebSocketConnect.cfg",
			"packages/internal/runtime/core/model/check-websocket-connect.mts",
			"packages/internal/runtime/core/model/WebSocketOutboundEvents.tla",
			"packages/internal/runtime/core/model/WebSocketOutboundEvents.cfg",
			"packages/internal/runtime/core/model/check-websocket-outbound-events.mts",
			"packages/internal/runtime/core/model/BindleKvTimer.tla",
			"packages/internal/runtime/core/model/BindleKvTimer.cfg",
			"packages/internal/runtime/core/model/check-bindle-kv-timer.mts",
			"packages/internal/runtime/core/model/BindleQueueHost.cfg",
			"packages/internal/runtime/core/model/check-bindle-queue-host.mts",
			"packages/internal/runtime/core/model/QueueGrantMapping.tla",
			"packages/internal/runtime/core/model/QueueGrantMapping.cfg",
			"packages/internal/runtime/core/model/check-queue-grant-mapping.mts",
			"packages/internal/core/kernel/model/DurableQueue.tla",
			"packages/internal/core/kernel/model/DurableQueue.cfg",
			"packages/internal/core/kernel/model/check-durable-queue.mts",
			"packages/internal/core/kernel/model/AtomicQueueCas.tla",
			"packages/internal/core/kernel/model/AtomicQueueCas.cfg",
			"packages/internal/core/kernel/model/check-atomic-queue-cas.mts",
			"packages/internal/core/kernel/model/QueueCompaction.tla",
			"packages/internal/core/kernel/model/QueueCompaction.cfg",
			"packages/internal/core/kernel/model/check-queue-compaction.mts",
			"packages/internal/core/kernel/model/MessagingExhaustion.tla",
			"packages/internal/core/kernel/model/MessagingExhaustion.cfg",
			"packages/internal/core/kernel/model/check-messaging-exhaustion.mts",
			"packages/internal/providers/iac/alchemy/model/RivetNamespace.cfg",
			"packages/internal/providers/iac/alchemy/model/check-rivet-namespace.mts",
			"packages/internal/providers/iac/alchemy/model/ResourceLifecycle.tla",
			"packages/internal/providers/iac/alchemy/model/ResourceLifecycle.cfg",
			"packages/internal/providers/iac/alchemy/model/check-resource-lifecycle.mts",
			"packages/internal/providers/iac/alchemy/src/lifecycle-capabilities.ts",
			"packages/internal/providers/iac/alchemy/model/CloudflareGrant.tla",
			"packages/internal/providers/iac/alchemy/model/CloudflareGrant.cfg",
			"packages/internal/providers/iac/alchemy/model/check-cloudflare-grants.mts",
			"packages/internal/providers/iac/alchemy/model/CloudflareSecret.tla",
			"packages/internal/providers/iac/alchemy/model/CloudflareSecret.cfg",
			"packages/internal/providers/iac/alchemy/model/check-cloudflare-secret.mts",
			"packages/internal/providers/iac/alchemy-rivet/model/check-http-topic-bus.mts",
			"packages/internal/providers/iac/alchemy/model/check-rivet-http-queue.mts",
			"packages/internal/providers/iac/alchemy/src/index.ts",
			"test/iac-alchemy-integration.test.ts",
			"packages/internal/providers/iac/alchemy-rivet/src/index.ts",
			"packages/internal/providers/iac/alchemy-rivet/model/RivetHttpTopicBus.tla",
			"packages/internal/providers/iac/alchemy-rivet/model/RivetHttpTopicBus.cfg",
			"packages/internal/providers/iac/alchemy-rivet/model/check-http-topic-bus.mts",
			"packages/internal/providers/iac/alchemy-rivet/test/rivet-topic-bus-alchemy.test.ts",
			"packages/internal/economics/dispatcher/model/IacRouting.tla",
			"packages/internal/economics/dispatcher/src/iac-target-routing.ts",
			"packages/internal/manifest/provider/src/billing.ts",
			"scripts/checks/iac-models.ts",
			"scripts/lib/model-check.mts",
			"scripts/test/model-check.test.ts",
			"scripts/test/pricing-workflow-model-trigger.test.ts",
			".github/workflows/pricing-ci.yml",
		]) {
			assert.equal(
				matchesAny(path, patterns),
				patterns === manualModels || !isProofInput(path),
				path,
			);
		}
	}
	const jobs = asObject(workflow.jobs);
	assert.equal(jobs?.route, undefined);
	const relay = asObject(jobs?.["relay-pricing-gate"]);
	assert.equal(asObject(relay?.with)?.cpus, 4);
	assert.match(
		asText(relay?.uses) ?? "",
		/^relayrunner\/actions\/\.github\/workflows\/relay\.yml@[0-9a-f]{40}$/u,
	);
	const pricingGate = asObject(jobs?.["pricing-gate"]);
	assert.deepEqual(asList(pricingGate?.needs), ["relay-pricing-gate"]);
	assert.equal(
		asText(pricingGate?.["runs-on"]),
		"${{ needs.relay-pricing-gate.outputs.runner }}",
	);
	const pricingSteps = asList(asObject(jobs?.["pricing-gate"])?.steps);
	const dependencyStep = pricingSteps
		?.map(asObject)
		.find((step) => step?.uses === "$/.github/actions/deps-layer");
	assert.equal(
		asObject(dependencyStep?.env)?.HOBO_CI_PRICING_FILTERS,
		"${{ matrix.filters }}",
	);
	const scope =
		pricingSteps?.findIndex((step) => asObject(step)?.id === "scope") ?? -1;
	assert.ok(pricingSteps && scope > 0);
	assert.equal(
		asObject(pricingSteps[scope])?.if,
		"github.event_name == 'push'",
	);
	assert.equal(
		asObject(pricingSteps[scope])?.run,
		"node --no-warnings scripts/ci/pricing-check.mts --scope",
	);
	for (const step of pricingSteps.slice(scope + 1)) {
		assert.ok(
			asText(asObject(step)?.if)?.includes(
				"steps.scope.outputs.required != 'false'",
			),
		);
	}
	assert.ok(
		!pricingSteps?.some((step) =>
			asText(asObject(step)?.run)?.includes(
				"scripts/test/pricing-workflow-model-trigger.test.ts",
			),
		),
	);
	const testStep = pricingSteps
		?.map((step) => asText(asObject(step)?.run))
		.find((run) =>
			run?.includes('scripts/ci/pricing-check.mts "${targets[@]}"'),
		);
	assert.ok(testStep);
	assert.match(
		testStep,
		/^\s*node --no-warnings scripts\/ci\/pricing-check\.mts "\$\{targets\[@\]\}"/mu,
	);
	const partitions =
		asList(asObject(asObject(pricingGate?.strategy)?.matrix)?.include) ?? [];
	assert.deepEqual(
		partitions.map((row) => asObject(row)?.suite),
		["pricing", "runtime", "rivet"],
	);
	const filtersBySuite = partitions.flatMap(
		(row) => asText(asObject(row)?.filters)?.split(/\s+/u) ?? [],
	);
	const words = new Set(filtersBySuite);
	assert.equal(words.size, filtersBySuite.length);
	for (const name of ["pricing", "dispatcher"]) {
		const manifest = JSON.parse(
			readFileSync(`packages/internal/economics/${name}/package.json`, "utf8"),
		);
		const scripts = asObject(asObject(manifest)?.scripts);
		assert.equal(
			scripts?.test,
			"vitest run --config ../../../../vitest.config.ts",
		);
		assert.equal(
			scripts?.["test:contract:consumer"],
			`${scripts?.test} contracts/consumer`,
		);
	}
	assert.ok(
		!pricingSteps?.some((step) =>
			asText(asObject(step)?.run)?.includes("test:contract:consumer"),
		),
	);
	assert.ok(!pricingLanes[0]?.script.includes("test:contract:consumer"));
	for (const name of [
		"@hobo/economics-pricing",
		"@hobo/economics-broker",
		"@hobo/control-plane",
		"@hobo/core",
		"@hobo/runtime-core",
		"@hobo/runtime-rivet",
		"@hobo/testing-conformance",
		"@hobo/runtime-wit",
		"@hobo/iac-alchemy-contracts",
		"@hobo/iac-alchemy",
		"@hobo/iac-alchemy-rivet",
		"@hobo/economics-dispatcher",
		"@hobo/data-events",
		"@hobo/manifest-provider",
	])
		assert.ok(words.has(`--filter=${name}`), name);
	assert.ok(
		pricingSteps?.some((step) =>
			asText(asObject(step)?.run)?.includes(
				"pnpm --filter @hobo/runtime-wit run wit:check",
			),
		),
	);
	const integrationIndex =
		pricingSteps?.findIndex((step) =>
			asText(asObject(step)?.run)?.includes(
				"test/iac-alchemy-integration.test.ts",
			),
		) ?? -1;
	const prerequisitesIndex =
		pricingSteps?.findIndex(
			(step) => asText(asObject(step)?.run) === testStep,
		) ?? -1;
	assert.deepEqual(integrationProjects(filtersBySuite), [
		"@hobo/bindles",
		"@hobo/runtime-local",
		"@hobo/iac-alchemy-rivet",
		"@hobo/economics-broker",
	]);
	assert.deepEqual(integrationProjects(["--filter=@hobo/runtime-core"]), []);
	assert.ok(integrationIndex >= 0, "Alchemy financial integration must run");
	assert.ok(
		prerequisitesIndex >= 0 && prerequisitesIndex < integrationIndex,
		"Alchemy integration prerequisites must build before the test",
	);
	const [gate, models, emulator] = pricingLanes as [
		(typeof pricingLanes)[number],
		(typeof pricingLanes)[number],
		(typeof pricingLanes)[number],
	];
	assert.equal(
		asText(asObject(jobs?.["relay-pricing-models"])?.if),
		"${{ github.event_name == 'workflow_dispatch' }}",
	);
	const listedModels = [
		...models.script.matchAll(
			/^ {2}((?:packages|scripts)\/\S+\.(?:mts|ts))$/gmu,
		),
	].map((match) => match[1]);
	assert.equal(
		new Set(listedModels).size,
		listedModels.length,
		"pricing models must run once",
	);
	const modelSteps = asList(asObject(jobs?.["pricing-models"])?.steps);
	const modelCheck = modelSteps
		?.map(asObject)
		.find((step) => asText(step?.name) === "Check models");
	assert.ok(modelCheck);
	assert.equal(modelCheck.env, undefined);
	assert.ok(
		!modelSteps?.some((step) =>
			asText(asObject(step)?.uses)?.startsWith("actions/setup-java@"),
		),
	);
	for (const checker of [
		"scripts/test/model-check.test.ts",
		"scripts/checks/iac-models.ts",
		"packages/internal/core/control-plane/model/check-catalog-routing-disclosure.mts",
		"packages/internal/economics/broker/model/check-catalog-pricing.mts",
		"packages/internal/economics/broker/model/check-quoted-catalog.mts",
		"packages/internal/economics/broker/model/check-yard-unpriced-quote.mts",
		"packages/internal/economics/broker/model/check-yard-quote-enumeration.mts",
		"packages/internal/economics/broker/model/check-yard-quote-search.mts",
		"packages/internal/manifest/provider/model/check-manifest-pricing-snapshot.mts",
		"scripts/checks/durable-topic-model.ts",
		"packages/internal/runtime/core/model/check-topic-provisioning.mts",
		"packages/internal/runtime/core/model/check-scheduler-outcome.mts",
		"packages/internal/runtime/core/model/check-job-wit-host.mts",
		"packages/internal/runtime/core/model/check-bindle-job-grants.mts",
		"packages/internal/runtime/core/model/check-bindle-schedule-grants.mts",
		"packages/internal/providers/runtime/rivet/model/check-scheduler-reservation.mts",
		"packages/internal/providers/runtime/rivet/model/check-rivet-calendar-schedule.mts",
		"packages/internal/providers/runtime/rivet/model/check-calendar-schedule.mts",
		"packages/internal/providers/runtime/rivet/model/check-job-reservation.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-scheduler-mapping.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-job-mapping.mts",
		"packages/internal/runtime/core/model/check-bindle-kv-grants.mts",
		"packages/internal/runtime/core/model/check-bindle-flag-scope.mts",
		"packages/internal/providers/cloud/cloudflare-yard/model/check-flagship-targeting.mts",
		"packages/internal/runtime/core/model/check-bindle-kv-scope.mts",
		"packages/internal/runtime/core/model/check-bindle-kv-startup.mts",
		"packages/internal/runtime/core/model/check-messaging-scope-startup.mts",
		"packages/internal/runtime/core/model/check-bindle-storage-startup.mts",
		"packages/internal/runtime/core/model/check-websocket-sessions.mts",
		"packages/internal/runtime/core/model/check-websocket-admission.mts",
		"packages/internal/runtime/core/model/check-websocket-component-startup.mts",
		"packages/internal/runtime/core/model/check-websocket-callback-outcome.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-native-durable-kv.mts",
		"packages/internal/runtime/core/model/check-bindle-bucket-objects.mts",
		"packages/internal/runtime/core/model/check-queue-input-outcome.mts",
		"packages/internal/runtime/core/model/check-topic-interface-outcome.mts",
		"packages/internal/runtime/core/model/check-object-wit-outcome.mts",
		"packages/internal/runtime/core/model/check-websocket-close.mts",
		"packages/internal/runtime/core/model/check-websocket-connect.mts",
		"packages/internal/runtime/core/model/check-websocket-outbound-events.mts",
		"packages/internal/runtime/core/model/check-bindle-kv-timer.mts",
		"packages/internal/runtime/core/model/check-messaging-operation-timer.mts",
		"packages/internal/data/core/model/check-document-record-scope.mts",
		"packages/internal/data/core/model/check-bindle-document-grants.mts",
		"packages/internal/core/kernel/model/check-job-submission.mts",
		"packages/internal/data/core/model/check-atomic-document-engine.mts",
		"packages/internal/data/sqlite/model/check-sqlite-authority-capacity.mts",
		"packages/internal/runtime/core/model/check-topic-journal.mts",
		"packages/internal/runtime/core/model/check-atomic-topic-journal.mts",
		"packages/internal/runtime/core/model/check-atomic-topic-dead-letter.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-rivet-document-binding.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-rivet-kv-binding.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-composed-mapping.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-bindle-topic-mapping.mts",
		"packages/internal/core/kernel/model/check-messaging-settlement.mts",
		"packages/internal/core/kernel/model/check-notification-submission.mts",
		"packages/internal/runtime/core/model/check-queue-grant-mapping.mts",
		"packages/internal/runtime/core/model/check-queue-actor-capacity.mts",
		"packages/internal/core/kernel/model/check-durable-queue.mts",
		"packages/internal/core/kernel/model/check-atomic-queue-cas.mts",
		"packages/internal/core/kernel/model/check-queue-compaction.mts",
		"packages/internal/core/kernel/model/check-messaging-exhaustion.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-topic-subscription-binding.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-http-document-binding.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-job-dependency.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-batch-job-source.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-batch-job-sources.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-http-job-binding.mts",
		"packages/internal/providers/iac/alchemy/model/check-dependency-groups.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-document-retry.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-http-topic-binding.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-shared-topic-binding.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-topic-component-routing.mts",
		"packages/internal/runtime/core/model/check-topic-host-composition.mts",
		"packages/internal/runtime/core/model/check-notification-wit-host.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-vite.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-static-schedule.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-calendar-schedule.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-queue.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-batch.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-init.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-verifier.mts",
		"packages/internal/providers/iac/alchemy/model/check-topic-bus-partitions.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-messaging-requests.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-container-mapping.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-crypto.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-source-revalidation.mts",
		"packages/internal/providers/iac/alchemy/model/check-runtime-effect-fence.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-graph-capture.mts",
		"packages/internal/providers/iac/alchemy/model/check-rivet-queue.mts",
		"packages/internal/providers/iac/alchemy/model/check-rivet-kv.mts",
		"packages/internal/providers/iac/alchemy/model/check-rivet-http-kv.mts",
		"packages/internal/providers/iac/alchemy/model/check-rivet-http-queue.mts",
		"packages/internal/providers/iac/alchemy/model/check-rivet-namespace.mts",
		"packages/internal/providers/iac/alchemy/model/check-resource-lifecycle.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-grants.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-secret.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-schedule-binding.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-queue.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-batch.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-init.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-verifier.mts",
		"packages/internal/providers/iac/alchemy/model/check-topic-bus-partitions.mts",
		"packages/internal/providers/iac/alchemy/model/check-cloudflare-messaging-requests.mts",
		"packages/internal/providers/iac/alchemy/model/check-aws-rollout-strategy.mts",
		"packages/internal/providers/iac/alchemy/model/check-container-ports.mts",
		"packages/internal/providers/iac/alchemy/model/check-existing-external.mts",
		"packages/internal/providers/iac/alchemy/model/check-external-composition.mts",
		"packages/internal/providers/iac/alchemy/model/check-binding-financial-coverage.mts",
		"packages/internal/providers/iac/alchemy/model/check-binding-ownership.mts",
		"packages/internal/providers/iac/alchemy/model/check-binding-financial-recheck.mts",
		"packages/internal/providers/iac/alchemy/model/check-external-check-capacity.mts",
		"packages/internal/providers/iac/alchemy/model/check-external-admission.mts",
		"packages/internal/providers/cloud/cloudflare-yard/model/check-external-endpoint-binding.mts",
		"packages/internal/providers/cloud/cloudflare-yard/model/check-notification-dispatch.mts",
	]) {
		assert.ok(
			modelSteps?.some((step) =>
				asText(asObject(step)?.run)?.includes(checker),
			),
			checker,
		);
		assert.ok(
			models.script.includes(checker),
			`pricing-models lane: ${checker}`,
		);
	}
	for (const checker of [
		"packages/internal/runtime/core/model/check-job-wit-host.mts",
		"packages/internal/runtime/core/model/check-bindle-job-grants.mts",
		"packages/internal/runtime/core/model/check-bindle-schedule-grants.mts",
	])
		assert.ok(
			models.script.includes(checker),
			`${checker} must run in the model lane`,
		);
	assert.ok(
		models.script.includes(
			"packages/internal/runtime/core/model/check-messaging-scope-startup.mts",
		),
		"messaging startup fencing must run in the model lane",
	);
	assert.ok(
		models.script.includes(
			"packages/internal/runtime/core/model/check-messaging-operation-timer.mts",
		),
		"asynchronous operation timers must run in the model lane",
	);
	assert.equal(
		models.script.split(
			"packages/internal/providers/iac/alchemy/model/check-aws-topic-component-routing.mts",
		).length - 1,
		1,
		"AWS topic component routing must run once in the model lane",
	);
	assert.equal(
		models.script.split(
			"packages/internal/runtime/core/model/check-topic-host-composition.mts",
		).length - 1,
		1,
		"topic host composition must run once in the model lane",
	);
	assert.equal(
		models.script.split(
			"packages/internal/runtime/core/model/check-notification-wit-host.mts",
		).length - 1,
		1,
		"notification host must run once in the model lane",
	);
	const gateCommands = laneCommands(gate.script);
	assert.ok(
		!gateCommands.includes(
			"node --experimental-strip-types --test scripts/test/pricing-workflow-model-trigger.test.ts",
		),
	);
	assert.ok(
		gateCommands.includes(
			"node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts",
		),
	);
	const gateTest = gateCommands.find((command) =>
		command.includes("pnpm exec turbo run build test"),
	);
	assert.ok(gateTest);
	const gateSuite = gateCommands.find((command) =>
		/pnpm exec turbo run test\s+--filter=@hobo\/iac-alchemy-rivet\s/u.test(
			command,
		),
	);
	assert.ok(gateSuite);
	assert.ok(
		!gate.script.includes("--exclude=test/rivet-composed-live.test.ts"),
	);
	assert.ok(!gate.script.includes("--filter=@hobo/rivet-composition"));
	assert.ok(words.has("--filter=@hobo/rivet-composition"));
	assert.ok(
		gateCommands.includes(
			"TURBO_HASH=prepared pnpm --filter @hobo/iac-alchemy-rivet run pretest",
		),
	);
	assert.match(
		gate.script,
		/--config=\.\.\/\.\.\/\.\.\/\.\.\/scripts\/ci\/rivet-vitest-shard\.config\.ts/u,
	);
	assert.ok(gate.script.includes("pricing-check.mts --targets"));
	const targets = validationFilters.join(" ");
	const validation = gateCommands.find((command) =>
		command.includes("pricing-check.mts --validation"),
	);
	assert.ok(validation?.includes('"${targets[@]}" "${exclusions[@]}"'));
	assert.ok(gateTest.includes('"${exclusions[@]}" "${targets[@]}"'));
	const filters = (command: string) =>
		command.split(/\s+/u).filter((word) => word.startsWith("--filter="));
	assert.deepEqual(
		new Set([
			...filters(targets),
			...filters(gateSuite),
			"--filter=@hobo/rivet-composition",
		]),
		new Set([...words].filter((word) => word.startsWith("--filter="))),
	);
	assert.ok(gateTest.startsWith("HOBO_TEST_TIMEOUT=120000 "));
	assert.ok(gateSuite.startsWith("HOBO_TEST_TIMEOUT=120000 "));
	assert.ok(
		gateCommands.includes("pnpm --filter @hobo/runtime-wit run wit:check"),
	);
	const inputs = gateCommands.find((command) =>
		command.startsWith("integration=("),
	);
	assert.equal(
		inputs,
		"integration=( --filter @hobo/control-plane --filter @hobo/iac-alchemy-rivet --filter @hobo/bindles --filter @hobo/runtime-local --filter @hobo/economics-broker )",
	);
	const conformance = gateCommands.find(
		(command) =>
			command.includes("--verify-generated") &&
			command.includes("--filter @hobo/testing-conformance"),
	);
	assert.ok(conformance);
	const graph = JSON.parse(readFileSync("turbo.json", "utf8")) as {
		tasks: Record<string, { dependsOn: string[] }>;
	};
	const dependencies = graph.tasks["@hobo/testing-conformance#test"]?.dependsOn;
	assert.ok(dependencies);
	for (const task of dependencies) {
		if (task.endsWith("#build"))
			assert.ok(conformance.split(" ").includes(task.slice(0, -6)), task);
	}
	const gateIntegration = gateCommands.findIndex((command) =>
		command.includes("test/iac-alchemy-integration.test.ts"),
	);
	for (const prefix of [
		'node --no-warnings scripts/dev/build-workspace.mts --verify-generated "${integration[@]}" --filter @hobo/testing-conformance',
		'pnpm exec turbo run build "${integration[@]}"',
	]) {
		const prerequisite = gateCommands.findIndex((command) =>
			command.startsWith(prefix),
		);
		assert.ok(prerequisite >= 0 && prerequisite < gateIntegration);
	}
	const gateSteps = asList(asObject(jobs?.["pricing-gate"])?.steps);
	const notificationDispatchChecker =
		"packages/internal/providers/cloud/cloudflare-yard/model/check-notification-dispatch.mts";
	assert.ok(gate.script.includes(notificationDispatchChecker));
	assert.ok(
		gateSteps?.some((step) =>
			asText(asObject(step)?.run)?.includes(notificationDispatchChecker),
		),
		notificationDispatchChecker,
	);
	assert.equal(gate.needs.install, true);
	assert.equal(models.needs.java, false);
	assert.equal(models.needs.install, true);
	assert.ok(!models.script.includes("tla2tools"));
	assert.equal(
		models.script.split(
			"packages/internal/core/control-plane/model/check-catalog-routing-disclosure.mts",
		).length - 1,
		1,
	);
	for (const model of [
		"packages/internal/runtime/core/model/check-bindle-storage-startup.mts",
		"packages/internal/providers/iac/alchemy/model/check-runtime-effect-fence.mts",
		"packages/internal/providers/iac/alchemy/model/check-resource-lifecycle.mts",
		"packages/internal/runtime/core/model/check-websocket-sessions.mts",
		"packages/internal/runtime/core/model/check-websocket-admission.mts",
		"packages/internal/runtime/core/model/check-websocket-component-startup.mts",
		"packages/internal/runtime/core/model/check-websocket-callback-outcome.mts",
		"packages/internal/runtime/core/model/check-websocket-close.mts",
		"packages/internal/runtime/core/model/check-websocket-connect.mts",
		"packages/internal/runtime/core/model/check-websocket-outbound-events.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-native-durable-kv.mts",
	])
		assert.equal(models.script.split(model).length - 1, 1, model);
	for (const model of [
		"packages/internal/providers/iac/alchemy/model/check-runtime-effect-fence.mts",
		"packages/internal/providers/iac/alchemy/model/check-resource-lifecycle.mts",
		"packages/internal/runtime/core/model/check-websocket-sessions.mts",
		"packages/internal/runtime/core/model/check-websocket-admission.mts",
		"packages/internal/runtime/core/model/check-websocket-component-startup.mts",
		"packages/internal/runtime/core/model/check-websocket-callback-outcome.mts",
		"packages/internal/providers/iac/alchemy-rivet/model/check-native-durable-kv.mts",
	])
		assert.equal(models.script.split(model).length - 1, 1, model);
	assert.equal(emulator.needs.docker, true);
	assert.equal(emulator.needs.install, true);
	const emulatorCommands = laneCommands(emulator.script);
	const emulatorBuild = emulatorCommands.findIndex((command) =>
		command.startsWith("pnpm exec turbo run build"),
	);
	const emulatorTest = emulatorCommands.indexOf(
		"pnpm --filter @hobo/yard-aws run test:aws-emulator",
	);
	assert.ok(emulatorBuild >= 0 && emulatorTest > emulatorBuild);
	const awsEmulatorRunner = readFileSync(
		"packages/internal/providers/cloud/aws-yard/test/run-official-aws-emulator.mts",
		"utf8",
	);
	for (const file of [
		"test/aws-external-emulator.test.ts",
		"test/aws-budget-emulator.test.ts",
	])
		assert.ok(
			awsEmulatorRunner.includes(file),
			`${file} must run in the AWS emulator lane`,
		);
});

it("selects independent AWS and Cloudflare suites on the same inputs locally and on main", () => {
	const providers = [
		{ lane: "aws-emulator", own: "aws", other: "cloudflare", docker: true },
		{
			lane: "cloudflare-workerd",
			own: "cloudflare",
			other: "aws",
			docker: false,
		},
	];
	for (const { lane: id, own, other, docker } of providers) {
		const lane = pricingLane(id);
		const workflow = workflowDocument(
			readFileSync(`.github/workflows/${id}.yml`, "utf8"),
		);
		const events = asObject(workflow.on);
		const push = asObject(events?.push);
		assert.deepEqual(push?.branches, ["main"]);
		assert.equal(events?.pull_request, undefined);
		assert.equal(events?.merge_group, undefined);
		assert.ok(Object.hasOwn(events ?? {}, "workflow_dispatch"));
		assert.deepEqual(push?.paths, lane.paths);
		assert.equal(lane.needs.docker, docker);
		assert.equal(
			matchesAny("packages/internal/providers/cd/s3/package.json", lane.paths),
			false,
		);
		const jobs = asObject(workflow.jobs);
		const job = asObject(jobs?.[id]);
		assert.deepEqual(job?.needs, [`relay-${id}`]);
		assert.equal(job?.["runs-on"], `\${{ needs.relay-${id}.outputs.runner }}`);
		assert.ok(
			asList(job?.steps)?.some(
				(step) => asObject(step)?.run === `bash scripts/ci/lanes/${id}.sh`,
			),
		);
		for (const suffix of [
			"src/index.ts",
			"test/provider.test.ts",
			"package.json",
		]) {
			for (const directory of [own, `${own}-yard`])
				assert.ok(
					matchesAny(
						`packages/internal/providers/cloud/${directory}/${suffix}`,
						lane.paths,
					),
				);
			for (const directory of [other, `${other}-yard`])
				assert.ok(
					!matchesAny(
						`packages/internal/providers/cloud/${directory}/${suffix}`,
						lane.paths,
					),
				);
		}
		for (const shared of [
			"packages/internal/economics/pricing/src/quote.ts",
			"packages/internal/providers/cloud/aws-sigv4/src/index.ts",
			"packages/internal/core/bindles/src/bindle.ts",
			"packages/internal/providers/iac/alchemy/src/index.ts",
			"packages/internal/runtime/wit/wit/deps/hobo-blobstore/hobo-blobstore.wit",
			"pnpm-lock.yaml",
		])
			assert.ok(matchesAny(shared, lane.paths), shared);
		assert.ok(
			!matchesAny(
				"packages/internal/economics/pricing/model/IacFixedPricing.tla",
				lane.paths,
			),
		);
	}
	const aws = pricingLane("aws-emulator").script;
	const catalog = "test/iac-alchemy-cloudflare-catalog.test.ts";
	assert.doesNotMatch(
		pricingLane("pricing-gate").script,
		/iac-alchemy-cloudflare-catalog/u,
	);
	for (const input of [
		catalog,
		"packages/internal/providers/data/object-r2/src/index.ts",
		"packages/internal/providers/data/object-r2/package.json",
	]) {
		assert.equal(matchesAny(input, pricingLane("aws-emulator").paths), false);
		assert.equal(
			matchesAny(input, pricingLane("cloudflare-workerd").paths),
			true,
		);
	}
	const cf = pricingLane("cloudflare-workerd").script;
	assert.doesNotMatch(aws, /cloudflare|workerd/u);
	assert.doesNotMatch(cf, /yard-aws|test:aws-emulator|docker/u);
	const commands = laneCommands(cf).filter((command) =>
		command.startsWith("pnpm "),
	);
	assert.match(
		commands[0] ?? "",
		/turbo run build.*--filter=@hobo\/yard-cloudflare/u,
	);
	assert.match(
		commands[1] ?? "",
		/tsrs --noEmit.*tsconfig.cloudflare-storage-tests.json/u,
	);
	const suites = commands[2]
		?.split(/\s+/u)
		.slice(4)
		.map((path) => path.split("/").at(-1));
	assert.deepEqual(
		suites?.sort(),
		[
			"iac-alchemy-cloudflare-catalog.test.ts",
			"cloudflare-flagship.test.ts",
			"cloudflare-flagship-host.test.ts",
			"cloudflare-flagship-simulator.test.ts",
			"cloudflare-external-runtime.test.ts",
			"cloudflare-external-mapper.test.ts",
			"cloudflare-external-budget.test.ts",
			"cloudflare-external-routing.test.ts",
			"cloudflare-kv-wit.test.ts",
			"cloudflare-kv-deadlines.test.ts",
			"cloudflare-kv-workerd.test.ts",
			"cloudflare-native-kv.test.ts",
			"cloudflare-r2-wit.test.ts",
			"cloudflare-r2-workerd.test.ts",
			"cloudflare-storage-component-workerd.test.ts",
			"cloudflare-d1-queue.test.ts",
			"cloudflare-d1-queue-plan.test.ts",
			"cloudflare-d1-queue-component.test.ts",
			"cloudflare-d1-document.test.ts",
			"cloudflare-d1-document-plan.test.ts",
			"cloudflare-d1-topic-bus.test.ts",
			"cloudflare-d1-topic-bus-plan.test.ts",
			"cloudflare-d1-topic-component.test.ts",
			"cloudflare-static-schedule.test.ts",
			"cloudflare-static-schedule-plan.test.ts",
			"cloudflare-d1-composed-plan.test.ts",
			"cloudflare-r2-queue-composition.test.ts",
			"cloudflare-r2-queue-financial.test.ts",
			"cloudflare-http-workerd-compat.test.ts",
			"cloudflare-container-mapper.test.ts",
			"cloudflare-container-plan.test.ts",
		].sort(),
	);
});

it("runs mapped Cloudflare containers in the Docker-backed workerd lane", () => {
	const lane = pricingLane("cloudflare-container");
	const workflow = workflowDocument(
		readFileSync(".github/workflows/cloudflare-container.yml", "utf8"),
	);
	const events = asObject(workflow.on);
	assert.deepEqual(asObject(events?.push)?.paths, lane.paths);
	assert.deepEqual(asObject(events?.push)?.branches, ["main"]);
	assert.equal(events?.pull_request, undefined);
	assert.equal(events?.merge_group, undefined);
	assert.ok(Object.hasOwn(events ?? {}, "workflow_dispatch"));
	assert.equal(lane.needs.docker, true);
	assert.ok(
		matchesAny(
			"packages/internal/providers/cloud/cloudflare-yard/src/cloudflare-container-mapper.ts",
			lane.paths,
		),
	);
	assert.ok(
		matchesAny(
			"packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-container-workerd.test.ts",
			lane.paths,
		),
	);
	const jobs = asObject(workflow.jobs);
	assert.deepEqual(
		asObject(asObject(jobs?.["relay-cloudflare-container"])?.with),
		{ os: "linux" },
	);
	const job = asObject(jobs?.["cloudflare-container"]);
	assert.ok(
		asList(job?.steps)?.some(
			(step) =>
				asObject(step)?.run === "bash scripts/ci/lanes/cloudflare-container.sh",
		),
	);
	assert.match(lane.script, /docker pull postgres@sha256:/u);
	assert.match(
		lane.script,
		/docker pull cloudflare\/proxy-everything:[^\s]+@sha256:/u,
	);
	assert.match(
		lane.script,
		/HOBO_CLOUDFLARE_CONTAINER_EMULATOR=1 pnpm exec vitest run .*cloudflare-container-workerd\.test\.ts/u,
	);
});

it("runs the core provider-boundary check when source or workspace dependencies change", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/pricing-ci.yml", "utf8"),
	);
	const events = asObject(workflow.on);
	const pushPatterns = asList(asObject(events?.push)?.paths)?.map(asText);
	assert.ok(pushPatterns?.every((pattern) => pattern !== undefined));
	for (const patterns of [
		pushPatterns as string[],
		...pricingLanes.map((lane) => [...lane.paths]),
	]) {
		for (const path of [
			"packages/internal/testing/core/src/json.ts",
			"packages/internal/manifest/trust/package.json",
			"packages/internal/economics/broker/src/iac-target.ts",
			"packages/internal/economics/backend-routing/src/index.ts",
			"apps/cli/package.json",
			"tools/schema-tools/package.json",
			"examples/durable-agent/package.json",
			"apps/site/package.json",
			"external/ts-autocode",
			"pnpm-workspace.yaml",
			"test/iac-alchemy-core-boundary.test.ts",
		])
			assert.ok(matchesAny(path, patterns), path);
	}
	const jobs = asObject(workflow.jobs);
	const steps = asList(asObject(jobs?.["pricing-gate"])?.steps);
	assert.ok(
		steps?.some((step) =>
			asText(asObject(step)?.run)?.includes(
				"node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts",
			),
		),
	);
	assert.ok(
		laneCommands(pricingLanes[0]?.script ?? "").includes(
			"node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts",
		),
	);
});

it("runs each bounded pricing model command only once", () => {
	const workflow = workflowDocument(
		readFileSync(".github/workflows/pricing-ci.yml", "utf8"),
	);
	const jobs = asObject(workflow.jobs);
	const job = asObject(jobs?.["pricing-models"]);
	const steps = asList(job?.steps);
	assert.ok(steps);
	const commands = steps.flatMap((step) => {
		const run = asText(asObject(step)?.run);
		return (
			run
				?.split("\n")
				.map((line) => line.trim())
				.filter(
					(line) =>
						line.startsWith("node --experimental-strip-types ") &&
						line.includes("/model/"),
				) ?? []
		);
	});
	assert.ok(commands.length > 0);
	assert.equal(new Set(commands).size, commands.length);
});
