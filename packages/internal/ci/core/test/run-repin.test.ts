import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { githubCiProviders as providers } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import configuration from "../data-models/fixtures/valid/configuration.json" with {
	type: "json",
};
import {
	AccountSchema,
	ConfigurationSchema,
	JobSchema,
} from "../src/_generated/ci_pb.js";
import { createCiSharedBudgetHooks } from "../src/shared-budget.js";
import { LeaseStore } from "../src/store.js";
import {
	createBudgetStoreFixture,
	NOW,
	quoteLease,
} from "./fixtures/shared-budget-store.js";

const LATER = "2026-10-30T12:00:06Z";

function reservedLease() {
	const store = new LeaseStore(":memory:", undefined, { providers });
	const account = create(AccountSchema, {
		id: "ci",
		budgetMicros: 10_000,
		maxRuntimeMinutes: 1,
		startupMinutes: 1,
		offers: [
			{
				id: "funded",
				provider: "github",
				providerAccountId: "team",
				backend: "gh-actions",
				runsOn: "ubuntu-24.04",
				enabled: true,
				bridgeAcknowledged: true,
				concurrency: 1,
				budgetMicros: 10_000,
				observedAt: NOW,
				validUntil: "2026-10-30T14:00:00Z",
				sourceUrl: "https://example.test/usage",
				priceMicrosPerMinute: 5,
			},
		],
	});
	const config = create(ConfigurationSchema, configuration);
	const binding = config.connections[0];
	if (!binding) throw new Error("missing repository binding");
	binding.accountId = account.id;
	config.accounts = [account];
	store.configure(config, 0, NOW);
	const lease = store.reserve(
		account,
		create(JobSchema, {
			id: 1,
			runId: 10,
			runAttempt: 1,
			action: "queued",
			repository: binding.repository,
			repositoryId: binding.repositoryId,
			installationId: binding.installationId,
		}),
		NOW,
	);
	if (!lease) throw new Error("missing reservation");
	return { store, lease };
}

describe("LeaseStore.repinRun", () => {
	it("moves only the run of an unsettled lease and replays it", () => {
		const { store, lease } = reservedLease();
		const repinned = store.repinRun(lease.id, 10, 11, NOW);
		expect({ ...repinned, originalRunId: 10 }).toEqual(lease);
		store.rebuild();
		expect(store.get(lease.id)?.originalRunId).toBe(11);
		expect(store.events().at(-1)?.type).toBe("ci.RunRepinned");
		store.close();
	});

	it("rejects another run, a settled lease and an unknown lease", () => {
		const { store, lease } = reservedLease();
		expect(() => store.repinRun(lease.id, 9, 11, NOW)).toThrow(
			"run re-pin does not match the lease's run",
		);
		expect(() => store.repinRun(lease.id, 10, 10, NOW)).toThrow(
			"run re-pin needs another positive run",
		);
		expect(() => store.repinRun("missing", 10, 11, NOW)).toThrow(
			"run re-pin requires a stored lease",
		);
		store.settle(lease.id, 27, 2, LATER);
		expect(() => store.repinRun(lease.id, 10, 11, LATER)).toThrow(
			"run re-pin requires an unsettled workflow lease",
		);
		expect(store.get(lease.id)?.originalRunId).toBe(10);
		store.close();
	});

	it("refuses to move a lease whose parent hold is keyed by its run", () => {
		const cleanup: (() => void)[] = [];
		try {
			const { account, config, directory, parent } =
				createBudgetStoreFixture(cleanup);
			const published = create(ConfigurationSchema, configuration);
			const binding = published.connections[0];
			if (!binding) throw new Error("missing repository binding");
			binding.accountId = account.id;
			config.connections = [binding];
			const store = new LeaseStore(`${directory}/ci.sqlite`, undefined, {
				providers,
				sharedBudget: createCiSharedBudgetHooks({
					authority: parent,
					quoteLease,
					now: () => NOW,
				}),
			});
			cleanup.push(() => store.close());
			store.configure(config, 0, NOW);
			const lease = store.reserve(
				account,
				create(JobSchema, {
					id: 52,
					runId: 37,
					runAttempt: 1,
					repositoryId: binding.repositoryId,
					repository: binding.repository,
					installationId: binding.installationId,
					action: "queued",
				}),
				NOW,
			);
			if (!lease?.budgetId) throw new Error("missing shared hold");
			expect(() => store.repinRun(lease.id, 37, 38, NOW)).toThrow(
				"run re-pin cannot move a shared-budget hold",
			);
			expect(store.get(lease.id)?.originalRunId).toBe(37);
		} finally {
			for (const close of cleanup.reverse()) close();
		}
	});
});
