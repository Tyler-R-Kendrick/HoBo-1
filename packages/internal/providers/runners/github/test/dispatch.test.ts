import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";

import {
	CATEGORY_SKUS,
	type CreditLedgerView,
	createExecutionHostRegistry,
	createGithubActionsClient,
	createGithubRunnerProvider,
	DISPATCH_DECIDED,
	type ExecutionHostProviderLike,
	emptyLedgerView,
	executionHostManifest,
	GITHUB_RUNNER_PROVIDER_ID,
	selectExecutionHost,
} from "../src/index.js";

function fixtureSibling(
	id: string,
	marginalPrice: string,
): ExecutionHostProviderLike {
	return {
		id,
		category: "runner",
		capabilityManifest() {
			const manifest = executionHostManifest("runner", { providerId: id });
			return {
				...manifest,
				cost: {
					...manifest.cost,
					facts: [
						{
							...manifest.cost.facts[0],
							marginalPrice,
						},
					],
				},
			};
		},
	};
}

function githubRunner() {
	return createGithubRunnerProvider({
		client: createGithubActionsClient({
			owner: "hobo-dev",
			repo: "hobo-jobs",
			token: async () => "unused-in-selection",
			fetch: async () => ({
				ok: true,
				status: 200,
				text: async () => "",
				json: async () => ({}),
			}),
		}),
	});
}

const SKU = CATEGORY_SKUS.runner;

function ledger(
	balances: CreditLedgerView["balances"],
	seq = 42,
): CreditLedgerView {
	return { seq, balanceHash: "sha256:test-balance", balances };
}

describe("Dispatcher cost routing over registered execution hosts (ADR-0071)", () => {
	it("refuses an unsupported minimum-cost objective spelling", () => {
		const registry = createExecutionHostRegistry([githubRunner()]);
		assert.throws(
			() =>
				selectExecutionHost(
					{
						category: "runner",
						dispatchId: "unknown-objective",
						units: 1,

						objective: "cost",
						ledgerView: emptyLedgerView(),
					},
					registry,
				),
			/unsupported objective/,
		);
	});
	it("the dispatch wire requires a current objective and at least one candidate", () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-runner-dispatch-"));
		const file = join(directory, "decision.json");
		const schema = fileURLToPath(
			new URL("../data-models/runner_github.cue", import.meta.url),
		);
		const cue =
			process.env.HOBO_CUE_BIN ??
			fileURLToPath(
				new URL("../../../../../../.tools/cue/v0.18.0/cue", import.meta.url),
			);
		const candidate = {
			provider: GITHUB_RUNNER_PROVIDER_ID,
			effectiveMarginalCost: "0.0060",
		};
		const vet = (objective: string, candidates: (typeof candidate)[]) => {
			writeFileSync(
				file,
				JSON.stringify({
					dispatchId: "wire-decision",
					category: "runner",
					selectedProvider: GITHUB_RUNNER_PROVIDER_ID,
					ledgerSeq: 1,
					balanceHash: "sha256:test-balance",
					objective,
					candidates,
				}),
			);
			const result = spawnSync(
				cue,
				["vet", "-d", "#DispatchDecidedRecord", schema, file],
				{ encoding: "utf8" },
			);
			if (result.error) throw result.error;
			return result;
		};
		try {
			const accepted = vet("min-cost", [candidate]);
			assert.equal(accepted.status, 0, accepted.stderr);
			assert.match(vet("cost", [candidate]).stderr, /objective/);
			assert.match(vet("min-cost", []).stderr, /candidates/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
	it("GitHub wins while its declared free minutes have headroom, and dispatch.Decided records why", () => {
		const registry = createExecutionHostRegistry([
			githubRunner(),
			fixtureSibling("paid-sibling", "0.0160"),
		]);
		const decision = selectExecutionHost(
			{
				category: "runner",
				dispatchId: "d-1",
				units: 10,
				ledgerView: ledger({
					[GITHUB_RUNNER_PROVIDER_ID]: { [SKU]: { freeHeadroom: 2000 } },
					"paid-sibling": { [SKU]: { freeHeadroom: 0 } },
				}),
			},
			registry,
		);

		assert.equal(decision.selectedProvider, GITHUB_RUNNER_PROVIDER_ID);
		assert.equal(decision.routingMode, "ranked");
		const fact = decision.dispatchDecided;
		assert.equal(fact.type, DISPATCH_DECIDED);
		assert.equal(fact.data.selectedProvider, GITHUB_RUNNER_PROVIDER_ID);
		assert.equal(fact.data.objective, "maximize-credits");
		assert.equal(fact.data.ledgerInput.view, "CreditLedgerView");
		assert.equal(fact.data.ledgerInput.seq, 42);
		assert.equal(fact.data.candidates.length, 2);
		assert.equal(fact.data.candidates[0]?.effectiveMarginalCost, 0);
	});

	it("free-tier exhaustion re-routes the next job to the cheapest remaining registered runner", () => {
		const registry = createExecutionHostRegistry([
			githubRunner(),
			fixtureSibling("self-hosted", "0.0000"),
		]);
		const decision = selectExecutionHost(
			{
				category: "runner",
				dispatchId: "d-2",
				units: 10,
				ledgerView: ledger({
					[GITHUB_RUNNER_PROVIDER_ID]: { [SKU]: { freeHeadroom: 0 } },
					"self-hosted": { [SKU]: { freeHeadroom: 100000 } },
				}),
			},
			registry,
		);

		assert.equal(decision.selectedProvider, "self-hosted");
		const github = decision.candidates.find(
			(candidate) => candidate.providerId === GITHUB_RUNNER_PROVIDER_ID,
		);
		assert.equal(github?.effectiveMarginalCost, 0.006);
	});

	it("ranks by the whole job's cost, so partial free headroom still counts", () => {
		const registry = createExecutionHostRegistry([
			fixtureSibling("mostly-free", "1.0000"),
			fixtureSibling("cheap-paid", "0.5000"),
		]);
		const decision = selectExecutionHost(
			{
				category: "runner",
				dispatchId: "d-partial",
				units: 10,
				ledgerView: ledger({
					"mostly-free": { [SKU]: { freeHeadroom: 9 } },
					"cheap-paid": { [SKU]: { freeHeadroom: 0 } },
				}),
			},
			registry,
		);

		assert.equal(decision.selectedProvider, "mostly-free");
		assert.deepEqual(
			decision.candidates.map((candidate) => candidate.totalCost),
			[1, 5],
		);
	});

	it("pinning a provider opts out of routing and says so in the fact", () => {
		const registry = createExecutionHostRegistry([
			githubRunner(),
			fixtureSibling("self-hosted", "0.0000"),
		]);
		const decision = selectExecutionHost(
			{
				category: "runner",
				dispatchId: "d-3",
				withProvider: GITHUB_RUNNER_PROVIDER_ID,
				ledgerView: emptyLedgerView(),
			},
			registry,
		);

		assert.equal(decision.selectedProvider, GITHUB_RUNNER_PROVIDER_ID);
		assert.equal(decision.routingMode, "pinned");
		assert.equal(decision.optedOutOfRouting, true);
	});

	it("selection is deterministic: identical inputs produce the identical decision fact", () => {
		const build = () =>
			selectExecutionHost(
				{
					category: "runner",
					dispatchId: "d-4",
					units: 5,
					ledgerView: ledger({}),
				},
				createExecutionHostRegistry([
					githubRunner(),
					fixtureSibling("self-hosted", "0.0000"),
				]),
			);
		assert.deepEqual(build(), build());
	});

	it("rejects unregistered pins and empty categories instead of inventing hosts", () => {
		const registry = createExecutionHostRegistry([githubRunner()]);
		assert.throws(() =>
			selectExecutionHost(
				{ category: "runner", dispatchId: "d-5", withProvider: "depot" },
				registry,
			),
		);
		assert.throws(() =>
			selectExecutionHost(
				{ category: "build-machine", dispatchId: "d-6" },
				registry,
			),
		);
	});
});
