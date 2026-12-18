import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_FLEET_MIN_FREE_RUNNERS,
	DEFAULT_ROUTING_STALL_MS,
	DEFAULT_SELF_UPDATE_INTERVAL_HOURS,
	DEFAULT_TRUNK_HEADROOM_FLEET_DEFER_MS,
	readBoxRoutingPolicy,
} from "../../packages/internal/providers/ci/gh-actions/src/isolated-worker/box-routing-policy.ts";
import {
	ROUTING_HOLD_ENTER_MS,
	ROUTING_HOLD_EXIT_MS,
} from "../../packages/internal/providers/ci/gh-actions/src/isolated-worker/routing-slip-state.ts";
import { resolveWorkerSlotConfig } from "../../packages/internal/providers/ci/gh-actions/src/isolated-worker/worker-slots.ts";
import { resolveWorkerStorePlan } from "../../packages/internal/providers/ci/gh-actions/src/isolated-worker/worker-store.ts";
import { parseCiRunnerRouting } from "../../packages/internal/providers/ci/gh-actions/src/relay-routing.ts";
import { judgeRoutingSlip as judgeWithProtobuf } from "../../packages/internal/providers/ci/gh-actions/src/routing-slip.ts";
import { BOX_ISOLATED_RUNNER_LABEL } from "../../packages/internal/providers/ci/gh-actions/src/runner-labels.ts";
import { parseRunnerRouting as parseWithZod } from "../../packages/internal/providers/ci/gh-actions/src/runner-routing.ts";
import {
	DEFAULT_GITHUB_MACHINE_TYPE,
	LOCAL_HOST_RUNNER_LABEL,
} from "../../packages/internal/providers/ci/runner-catalog/src/runner-tiers.ts";
import { DEFAULT_REUSE_MERGE_QUEUE } from "../ci/merge-queue-reuse.mts";
import { mainWorkspaceParallelCap } from "../ci/plan-main-workspace-shards.mts";
import { fleetLabelFor, parseRouteMode } from "../ci/route-runner.mts";
import {
	judgeRoutingSlip,
	parseRunnerRouting,
	type RoutingSlipRefusal,
	readRunnerRouting,
	routingLabels,
} from "../ci/runner-routing.mts";
import { withFields } from "./support/json-overlay.ts";

const repoFile = (path: string) =>
	readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const FIXTURES =
	"packages/internal/providers/ci/gh-actions/data-models/fixtures";
const fixtureNames = (kind: "valid" | "invalid", prefix: string) =>
	readdirSync(new URL(`../../${FIXTURES}/${kind}`, import.meta.url))
		.filter((name) => name.startsWith(prefix))
		.sort();
const fixture = (kind: "valid" | "invalid", name: string) =>
	repoFile(`${FIXTURES}/${kind}/${name}`);

const committedText = repoFile(".hobo/ci.json");
const committed = readRunnerRouting(committedText);
const ISSUED = Date.parse("2026-11-13T16:00:00.000Z");
const LABELS = new Set([
	"hobo",
	"hobo-trunk",
	"hobo-local-host",
	"ubuntu-24.04",
]);
const context = {
	repository: "Hobo-Labs/HoBo",
	nowMs: ISSUED + 60_000,
	labels: LABELS,
};

describe("the dependency-free routing reader", () => {
	it("uses Node's built-ins only, so the route job's sparse checkout can run it", () => {
		const imports = [
			...repoFile("scripts/ci/runner-routing.mts").matchAll(
				/^import .* from "([^"]+)";$/gmu,
			),
		].map((match) => match[1]);
		assert.deepEqual(
			imports.filter((name) => !name?.startsWith("node:")),
			[],
		);
	});

	it("reads the committed runnerRouting, and its labels are the slip's allowlist", () => {
		assert.ok(committed);
		assert.deepEqual([...routingLabels(committed)].sort(), [
			"hobo",
			"hobo-local-host",
			"hobo-trunk",
			"ubuntu-24.04",
		]);
	});

	it("agrees with the zod parser on every policy fixture and the committed file", () => {
		for (const kind of ["valid", "invalid"] as const)
			for (const name of fixtureNames(kind, "runner-routing")) {
				const value = JSON.parse(fixture(kind, name));
				const mine = parseRunnerRouting(value);
				assert.deepEqual(mine, parseWithZod(value), name);
				assert.equal(mine !== undefined, kind === "valid", name);
			}
		assert.deepEqual(committed, parseCiRunnerRouting(committedText));
	});

	it("refuses a policy the zod parser refuses", () => {
		const base = JSON.parse(fixture("valid", "runner-routing.json"));
		assert.ok(parseRunnerRouting(withFields(base, {})));
		assert.ok(parseWithZod(withFields(base, {})));
		const variants = [
			withFields(base, { extra: true }),
			withFields(base, { localRunner: "false" }),
			withFields(base, { queue: { ...base.queue, maxQueued: 0 } }),
			withFields(base, { queue: { ...base.queue, maxQueued: 1001 } }),
			withFields(base, { queue: { ...base.queue, maxWaitSeconds: 1.5 } }),
			withFields(base, { labels: { ...base.labels, github: "Ubuntu-24.04" } }),
			withFields(base, { box: { ...base.box, trunkLend: true } }),
			withFields(base, { box: { ...base.box, jobAdmission: "poll" } }),
			withFields(base, { box: { ...base.box, slots: 65 } }),
			withFields(base, { mainWorkspaceParallelCap: 33 }),
			withFields(base, {
				mergeGroup: { reusePrFabric: "false", minPoolHealth: "healthy" },
			}),
			withFields(base, { mergeGroup: { reusePrFabric: false } }),
			withFields(base, {
				mergeGroup: { reusePrFabric: false, minPoolHealth: "down" },
			}),
			withFields(base, { mergeGroup: null }),
			withFields(base, {
				mergeGroup: {
					reusePrFabric: true,
					minPoolHealth: "healthy",
					extra: true,
				},
			}),
			withFields(base, {
				externalPools: [{ labels: [], runnerNamePrefix: "a", maxRunners: 1 }],
			}),
			withFields(base, { verdict: { ...base.verdict, stallMs: 1000 } }),
			null,
			[],
		];
		for (const variant of variants) {
			assert.equal(parseRunnerRouting(variant), undefined);
			assert.equal(parseWithZod(variant), undefined);
		}
		assert.equal(readRunnerRouting("{}"), undefined);
		assert.equal(readRunnerRouting("not json"), undefined);
		assert.equal(readRunnerRouting(undefined), undefined);
	});

	it("requires complete routing policies in both parsers", () => {
		for (const sample of [
			{},
			{ mergeGroup: {} },
			{ box: { slots: 1 } },
			{ queue: { maxQueued: 64 } },
		]) {
			assert.equal(parseRunnerRouting(sample), undefined);
			assert.equal(parseWithZod(sample), undefined);
		}
		const fixturePolicy = JSON.parse(fixture("valid", "runner-routing.json"));
		const { mergeGroup: _omitted, ...absent } = fixturePolicy;
		assert.equal(parseRunnerRouting(absent), undefined);
		assert.deepEqual(
			parseRunnerRouting(
				withFields(fixturePolicy, {
					mergeGroup: { reusePrFabric: false, minPoolHealth: "degraded" },
				}),
			)?.mergeGroup,
			{ reusePrFabric: false, minPoolHealth: "degraded" },
		);
	});
});

describe("the routing slip, read without dependencies (M4)", () => {
	const judge = (text: string, at = context) => {
		const judgement = judgeRoutingSlip(text, at);
		return judgement.ok ? "used" : judgement.why;
	};

	it("is used from every valid fixture, as the protobuf parser reads it", () => {
		for (const name of fixtureNames("valid", "routing-slip")) {
			const text = fixture("valid", name);
			const mine = judgeRoutingSlip(text, context);
			assert.equal(mine.ok, true, name);
			assert.deepEqual(mine, judgeWithProtobuf(text, context), name);
		}
	});

	it("is never used from an invalid fixture, for the reason the protobuf parser gives", () => {
		const expected = new Map<string, RoutingSlipRefusal>(
			Object.entries({
				"routing-slip-expired.json": "expired",
				"routing-slip-figure-in-reason.json": "malformed",
				"routing-slip-free-slots.json": "malformed",
				"routing-slip-label-not-allowed.json": "label-not-allowed",
				"routing-slip-missing-class.json": "malformed",
				"routing-slip-tier-disagrees.json": "malformed",
				"routing-slip-unknown-class.json": "malformed",
				"routing-slip-version.json": "malformed",
				"routing-slip-wrong-repository.json": "wrong-repository",
			} satisfies Record<string, RoutingSlipRefusal>),
		);
		assert.deepEqual(
			fixtureNames("invalid", "routing-slip"),
			[...expected.keys()].sort(),
		);
		for (const name of fixtureNames("invalid", "routing-slip")) {
			const text = fixture("invalid", name);
			assert.equal(judge(text), expected.get(name), name);
			assert.deepEqual(
				judgeRoutingSlip(text, context),
				judgeWithProtobuf(text, context),
				name,
			);
		}
	});

	it("is not used once it has expired, by the reader's clock", () => {
		const text = fixture("valid", "routing-slip.json");
		assert.equal(
			judge(text, { ...context, nowMs: ISSUED + 600_000 - 1 }),
			"used",
		);
		assert.equal(
			judge(text, { ...context, nowMs: ISSUED + 600_000 }),
			"expired",
		);
	});

	it("is not used by another repository, or with a label the policy does not commit", () => {
		const text = fixture("valid", "routing-slip.json");
		assert.equal(
			judge(text, { ...context, repository: "hobo-labs/fork" }),
			"wrong-repository",
		);
		assert.equal(
			judge(text, {
				...context,
				labels: new Set(["hobo"]),
			}),
			"label-not-allowed",
		);
	});

	it("agrees with the protobuf parser on text that is not the slip's canonical JSON", () => {
		const slip = JSON.parse(fixture("valid", "routing-slip.json"));
		const { issuedAt, ...withoutIssuedAt } = slip;
		const texts = [
			"",
			"null",
			"[]",
			"{",
			"1",
			JSON.stringify(withFields(slip, { version: "1" })),
			JSON.stringify(withFields(slip, { version: 1.5 })),
			JSON.stringify(withFields(slip, { relay: null })),
			JSON.stringify(withFields(slip, { relay: {} })),
			JSON.stringify(withFields(withoutIssuedAt, { issued_at: issuedAt })),
			JSON.stringify(withoutIssuedAt),
			JSON.stringify(withFields(slip, { issuedAt: "2026-11-13T16:00:00Z" })),
			JSON.stringify(
				withFields(slip, { issuedAt: "2026-02-30T16:00:00.000Z" }),
			),
			JSON.stringify(
				withFields(slip, { expiresAt: "2026-11-13T16:10:00.001Z" }),
			),
			JSON.stringify(withFields(slip, { classes: [] })),
			JSON.stringify(
				withFields(slip, { classes: { ...slip.classes, pr: null } }),
			),
			JSON.stringify(
				withFields(slip, {
					classes: { ...slip.classes, pr: { ...slip.classes.pr, tier: "" } },
				}),
			),
			JSON.stringify(
				withFields(slip, {
					relay: { ...slip.relay, commit: "C7EC8D449" },
				}),
			),
			JSON.stringify(withFields(slip, { repository: "hobo-labs/hobo/extra" })),
		];
		for (const text of texts) {
			const contextFor = { ...context };
			assert.equal(judgeRoutingSlip(text, contextFor).ok, false, text);
			assert.deepEqual(
				judgeRoutingSlip(text, contextFor),
				judgeWithProtobuf(text, contextFor),
				text,
			);
		}
	});
});

describe("committed runnerRouting across the box, relay and runner workflow", () => {
	const daemon = repoFile(
		"packages/internal/providers/ci/gh-actions/scripts/isolated-worker-daemon-main.mts",
	);

	it("box: the daemon reads the exact policy committed in its checkout", () => {
		assert.ok(committed);
		assert.match(daemon, /readBoxRoutingPolicy\(checkoutRoot\)/u);
		assert.deepEqual(
			committed,
			readBoxRoutingPolicy(fileURLToPath(new URL("../..", import.meta.url)))
				.policy,
		);
	});

	it("uses the committed pin and class labels", () => {
		assert.ok(committed);
		assert.equal(committed.pin, parseRouteMode(undefined));
		assert.equal(fleetLabelFor("pull_request", committed.labels), "hobo");
		assert.equal(fleetLabelFor("push", committed.labels), "hobo-trunk");
		assert.equal(committed.labels.github, DEFAULT_GITHUB_MACHINE_TYPE);
		assert.equal(committed.labels.local, LOCAL_HOST_RUNNER_LABEL);
		assert.equal(committed.labels.box, BOX_ISOLATED_RUNNER_LABEL);
		assert.equal(committed.boxRunner, false);
		assert.deepEqual(committed.queue, { maxWaitSeconds: 120, maxQueued: 32 });
	});

	it("main gate: the plan's parallel cap and merge-queue reuse", () => {
		assert.ok(committed);
		assert.equal(committed.mainGate.reuseMergeQueue, DEFAULT_REUSE_MERGE_QUEUE);
		assert.equal(committed.mainWorkspaceParallelCap, 4);
		assert.equal(
			mainWorkspaceParallelCap(committed),
			committed.mainWorkspaceParallelCap,
		);
	});

	it("verdict: the reporter's free-runner floor, hysteresis and pools", () => {
		assert.ok(committed);
		assert.equal(
			committed.verdict.minFreeRunners,
			DEFAULT_FLEET_MIN_FREE_RUNNERS,
		);
		assert.equal(committed.verdict.enterMs, ROUTING_HOLD_ENTER_MS);
		assert.equal(committed.verdict.exitMs, ROUTING_HOLD_EXIT_MS);
		assert.deepEqual(committed.externalPools, [
			{
				labels: ["hobo-agent37"],
				runnerNamePrefix: "hobo-a37-",
				maxRunners: 8,
			},
			{
				labels: ["hobo-arc"],
				runnerNamePrefix: "hobo-arc-",
				maxRunners: 4,
			},
		]);
		assert.equal(committed.verdict.stallMs, DEFAULT_ROUTING_STALL_MS);
		assert.equal(committed.verdict.stallMs, 10 * 60_000);
	});

	it("box: the slot split, admission and the daemon's own defaults", () => {
		assert.ok(committed);
		const slots = resolveWorkerSlotConfig({});
		assert.deepEqual(
			{
				slots: committed.box.slots,
				trunkSlots: committed.box.trunkSlots,
				mergeGroupLeases: committed.box.mergeGroupLeases,
				prCapWithTrunk: committed.box.prCapWithTrunk,
			},
			slots,
		);
		assert.equal(
			committed.box.jobAdmission,
			resolveWorkerStorePlan({}, "/home/box").admission,
		);
		assert.equal(committed.box.capacityVolatilityMb, 1024);
		assert.equal(committed.box.trunkLend, 0);
		assert.equal(
			committed.box.trunkHeadroomFleetDeferMs,
			DEFAULT_TRUNK_HEADROOM_FLEET_DEFER_MS,
		);
	});

	it("self-update: on, every three hours (ADR-0181, 3.8)", () => {
		assert.ok(committed);
		assert.deepEqual(committed.selfUpdate, {
			enabled: true,
			intervalHours: DEFAULT_SELF_UPDATE_INTERVAL_HOURS,
		});
		assert.equal(DEFAULT_SELF_UPDATE_INTERVAL_HOURS, 3);
	});
});
