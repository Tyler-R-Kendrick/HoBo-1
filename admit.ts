import { githubMachineTypes } from "./.sdk/packages/internal/providers/ci/runner-catalog/src/machine-catalog.ts";
import { machineFit } from "./.sdk/packages/internal/ci/core/src/runner-order/machine-spec.ts";
import assert from "node:assert/strict";
import { selectProvider } from "./.current/packages/internal/providers/ci/gh-actions/src/provider-routing.ts";
import {
	parseProviderSettings,
	updateProviderSettings,
} from "./.current/packages/internal/providers/ci/gh-actions/src/provider-settings.ts";
import { buildRunnerIntegration } from "./.current/packages/internal/providers/ci/gh-actions/src/runner-integrations.ts";
import { labelMachine } from "./.current/packages/internal/providers/ci/gh-actions/src/isolated-worker/job-machine.ts";

export function admit(
	run: any,
	manifest: { vcpus: number; memoryGb: number; os: string; arch: string },
	label: string,
) {
	const repository = "Tyler-R-Kendrick/HoBo-1";
	assert.equal(run.repository.id, 1470849809);
	assert.equal(run.repository.full_name, repository);
	assert.equal(run.repository.owner.type, "User");
	assert.equal(run.repository.private, false);
	assert.equal(run.event, "push");
	const settings = (publicRepositories: boolean) =>
		updateProviderSettings(
			parseProviderSettings(),
			JSON.stringify({
				integration: {
					...buildRunnerIntegration("jog", { runsOn: [label] }),
					enabled: true,
				},
				routing: {
					repositoryIds: [1470849809],
					priority: 1,
					publicRepositories,
				},
			}),
		);
	const capacity = githubMachineTypes("jog", false, String(run.id)).find(
		(offer) => offer.label === label,
	)?.capacity;
	assert(capacity);
	const quoted = labelMachine("jog", label, true);
	if (quoted) {
		assert.equal(quoted.vcpus, capacity.vcpus);
		assert.equal(quoted.memoryGb, capacity.memoryGb);
	}
	const route = (
		allow = true,
		id = run.repository.id,
		gb = manifest.memoryGb,
		cpu = manifest.vcpus,
	) =>
		machineFit({ ...manifest, vcpus: cpu, memoryGb: gb }, capacity) === "fit"
			? selectProvider(
					settings(allow),
					{ id: run.id, repository: { ...run.repository, id } },
					repository,
					new URLSearchParams({
						platform: manifest.os + "-" + manifest.arch,
						vcpus: String(cpu),
						"memory-gb": String(gb),
					}),
				)
			: undefined;
	const chosen = route();
	assert.deepEqual(chosen, {
		provider: "jog",
		runner: label,
		platform: "linux-x64",
	});
	assert.equal(route(false), undefined);
	assert.equal(route(true, 1470849810), undefined);
	assert.equal(
		route(true, run.repository.id, capacity.memoryGb + 1),
		undefined,
	);
	assert.equal(
		route(true, run.repository.id, manifest.memoryGb, capacity.vcpus + 1),
		undefined,
	);
	return {
		chosen,
		capacity,
		hostedClassKnown: !!quoted,
		revokedDenied: true,
		otherRepoDenied: true,
		oversizeDenied: true,
	};
}
