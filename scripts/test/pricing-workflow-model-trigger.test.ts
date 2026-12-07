import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { it } from "node:test";
import { asList, asObject, asText } from "../ci/attestation.mts";
import { workflowDocument } from "../lib/workflow-job-steps.mts";

type PullRequestLane = Readonly<{
	events: readonly string[];
	paths: readonly string[];
	needs: Readonly<Record<string, boolean>>;
}>;

function pullRequestLane(id: string): PullRequestLane & { script: string } {
	const lane = JSON.parse(
		readFileSync(`scripts/ci/lanes/${id}.json`, "utf8"),
	) as PullRequestLane;
	assert.deepEqual(lane.events, ["pull_request"], id);
	return {
		...lane,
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
	pullRequestLane,
);

it("runs pricing models and affected suites for stacked pull requests", () => {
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
	for (const patterns of [
		pushPatterns as string[],
		...pricingLanes.map((lane) => [...lane.paths]),
	]) {
		for (const path of [
			"packages/economics/pricing/model/IacDestroyPricing.tla",
			"packages/economics/pricing/model/IacFixedPricing.tla",
			"packages/economics/pricing/model/IacPricingScope.tla",
			"packages/economics/pricing/src/quote.ts",
			"packages/economics/pricing/src/fixed-charge-coverage.ts",
			"packages/economics/broker/model/IacBudget.tla",
			"packages/economics/broker/model/CatalogPricing.tla",
			"packages/economics/broker/model/CatalogPricing.cfg",
			"packages/economics/broker/model/IacPricedReceipt.tla",
			"packages/economics/broker/model/IacPricedReceipt.cfg",
			"packages/economics/broker/src/iac-target.ts",
			"packages/economics/backend-routing/src/index.ts",
			"packages/core/control-plane/model/IacTransitions.tla",
			"packages/core/control-plane/src/orchestrator/recovery.ts",
			"packages/core/kernel/model/JobSubmission.tla",
			"packages/core/kernel/model/JobSubmission.cfg",
			"packages/core/kernel/src/ports/job.ts",
			"packages/core/kernel/src/ports/durable-messaging.ts",
			"packages/core/kernel/test/durable-messaging-model.test.ts",
			"packages/runtime/core/src/durable-messaging-host.ts",
			"packages/runtime/core/test/durable-messaging-async-component.test.ts",
			"packages/providers/runtime/rivet/src/distributed-journal.ts",
			"packages/providers/runtime/rivet/test/distributed-journal.test.ts",
			"packages/runtime/core/model/DurableTopic.tla",
			"packages/runtime/core/model/DurableTopic.cfg",
			"packages/runtime/core/model/DeclaredTopics.tla",
			"packages/runtime/core/model/DeclaredTopics.cfg",
			"packages/runtime/core/model/TopicProvisioning.tla",
			"packages/runtime/core/model/TopicProvisioning.cfg",
			"packages/providers/iac/alchemy-rivet/model/RivetDocumentBinding.tla",
			"packages/providers/iac/alchemy-rivet/model/RivetDocumentBinding.cfg",
			"packages/providers/iac/alchemy-rivet/model/RivetKvBinding.tla",
			"packages/providers/iac/alchemy-rivet/model/RivetKvBinding.cfg",
			"packages/providers/iac/alchemy-rivet/model/RivetMessagingBudget.tla",
			"packages/providers/iac/alchemy-rivet/model/RivetMessagingBudget.cfg",
			"packages/providers/iac/alchemy-rivet/model/BindleComposedMapping.tla",
			"packages/providers/iac/alchemy-rivet/model/BindleComposedMapping.cfg",
			"packages/providers/iac/alchemy-rivet/model/BindleMessagingMapping.tla",
			"packages/providers/iac/alchemy-rivet/model/BindleMessagingMapping.cfg",
			"packages/providers/iac/alchemy-rivet/model/BindleTopicMapping.tla",
			"packages/providers/iac/alchemy-rivet/model/BindleTopicMapping.cfg",
			"packages/data/core/model/DocumentRecordScope.tla",
			"packages/data/core/model/DocumentRecordScope.cfg",
			"packages/data/core/model/BindleDocumentGrants.tla",
			"packages/data/core/model/BindleDocumentGrants.cfg",
			"packages/data/sqlite/model/SqliteAuthorityCapacity.tla",
			"packages/data/sqlite/model/SqliteAuthorityCapacity.cfg",
			"packages/data/sqlite/model/SqliteDocumentExecutor.tla",
			"packages/data/sqlite/model/SqliteDocumentExecutor.cfg",
			"packages/data/core/model/AtomicDocumentEngine.tla",
			"packages/data/core/model/AtomicDocumentEngine.cfg",
			"packages/runtime/core/model/TopicPolicy.tla",
			"packages/runtime/core/model/TopicPolicy.cfg",
			"packages/runtime/core/model/BindleTopicGrants.tla",
			"packages/runtime/core/model/BindleTopicGrants.cfg",
			"packages/runtime/core/model/TopicJournal.tla",
			"packages/runtime/core/model/TopicJournal.cfg",
			"packages/runtime/core/model/AtomicTopicJournal.tla",
			"packages/runtime/core/model/AtomicTopicJournal.cfg",
			"packages/runtime/core/model/AtomicTopicDeadLetter.tla",
			"packages/runtime/core/model/AtomicTopicDeadLetter.cfg",
			"packages/runtime/core/model/BindleTopicClient.tla",
			"packages/runtime/core/model/BindleTopicClient.cfg",
			"scripts/checks/durable-topic-model.ts",
			"packages/testing/conformance/src/durable-messaging-conformance.ts",
			"packages/testing/conformance/test/durable-messaging-conformance.test.ts",
			"packages/runtime/wit/wit/deps/hobo-durable-messaging/hobo-durable-messaging.wit",
			"packages/providers/iac/alchemy/model/AwsTopicSubscriptionBinding.tla",
			"packages/providers/iac/alchemy/model/AwsTopicSubscriptionBinding.cfg",
			"packages/providers/iac/alchemy/model/AwsHttpDocumentBinding.tla",
			"packages/providers/iac/alchemy/model/AwsHttpDocumentBinding.cfg",
			"packages/providers/iac/alchemy/model/AwsJobDependency.tla",
			"packages/providers/iac/alchemy/model/AwsJobDependency.cfg",
			"packages/providers/iac/alchemy/model/AwsBatchJobSources.tla",
			"packages/providers/iac/alchemy/model/AwsBatchJobSources.cfg",
			"packages/providers/iac/alchemy/model/AwsBatchJobSource.tla",
			"packages/providers/iac/alchemy/model/AwsBatchJobSource.cfg",
			"packages/providers/iac/alchemy/model/AwsHttpJobBinding.tla",
			"packages/providers/iac/alchemy/model/AwsHttpJobBinding.cfg",
			"packages/providers/iac/alchemy/model/DependencyGroups.tla",
			"packages/providers/iac/alchemy/model/DependencyGroups.cfg",
			"packages/providers/iac/alchemy/model/AwsDocumentRetry.tla",
			"packages/providers/iac/alchemy/model/AwsDocumentRetry.cfg",
			"packages/providers/iac/alchemy/model/AwsHttpTopicBinding.tla",
			"packages/providers/iac/alchemy/model/AwsHttpTopicBinding.cfg",
			"packages/providers/iac/alchemy/model/AwsSharedTopicBinding.tla",
			"packages/providers/iac/alchemy/model/AwsSharedTopicBinding.cfg",
			"packages/providers/iac/alchemy/model/AwsViteMapping.tla",
			"packages/providers/iac/alchemy/test/run-official-aws-emulator.mts",
			"packages/providers/iac/alchemy/model/AwsViteMapping.cfg",
			"packages/providers/iac/alchemy/model/HttpUiMapping.tla",
			"packages/providers/iac/alchemy/model/HttpUiMapping.cfg",
			"packages/providers/iac/alchemy/model/AwsStaticSchedule.tla",
			"packages/providers/iac/alchemy/model/AwsStaticSchedule.cfg",
			"packages/providers/iac/alchemy/model/AwsCryptoOperation.tla",
			"packages/providers/iac/alchemy/model/AwsCryptoOperation.cfg",
			"packages/providers/iac/alchemy/model/AwsGraphCapture.tla",
			"packages/providers/iac/alchemy/model/AwsGraphCapture.cfg",
			"packages/providers/iac/alchemy/model/AwsSourceRevalidation.tla",
			"packages/providers/iac/alchemy/model/AwsSourceRevalidation.cfg",
			"packages/providers/iac/alchemy/model/IacGrant.tla",
			"packages/providers/iac/alchemy/model/SharedMapping.tla",
			"packages/providers/iac/alchemy/model/SharedMapping.cfg",
			"packages/providers/iac/alchemy/model/RivetQueue.tla",
			"packages/providers/iac/alchemy/model/RivetQueue.cfg",
			"packages/providers/iac/alchemy/model/RivetKv.tla",
			"packages/providers/iac/alchemy/model/RivetKv.cfg",
			"packages/providers/iac/alchemy/model/RivetHttpKv.tla",
			"packages/providers/iac/alchemy/model/RivetHttpKv.cfg",
			"packages/providers/iac/alchemy/model/RivetHttpQueue.tla",
			"packages/providers/iac/alchemy/model/RivetHttpQueue.cfg",
			"packages/providers/iac/alchemy/model/RivetNamespace.tla",
			"packages/core/kernel/model/NotificationSubmission.tla",
			"packages/core/kernel/model/NotificationSubmission.cfg",
			"packages/core/kernel/model/MessagingSettlement.tla",
			"packages/core/kernel/model/MessagingSettlement.cfg",
			"packages/runtime/core/model/QueueActorCapacity.tla",
			"packages/runtime/core/model/QueueActorCapacity.cfg",
			"packages/runtime/core/model/BindleQueueHost.tla",
			"packages/runtime/core/model/BindleKvGrants.tla",
			"packages/runtime/core/model/BindleKvGrants.cfg",
			"packages/runtime/core/model/BindleKvScope.tla",
			"packages/runtime/core/model/BindleKvScope.cfg",
			"packages/runtime/core/model/BindleStorageStartup.tla",
			"packages/runtime/core/model/BindleStorageStartup.cfg",
			"packages/runtime/core/model/BindleKvStartup.tla",
			"packages/runtime/core/model/BindleKvStartup.cfg",
			"packages/runtime/core/model/BindleBucketObjects.tla",
			"packages/runtime/core/model/BindleBucketObjects.cfg",
			"packages/runtime/core/model/TopicInterfaceOutcome.tla",
			"packages/runtime/core/model/TopicInterfaceOutcome.cfg",
			"packages/runtime/core/model/QueueInputOutcome.tla",
			"packages/runtime/core/model/QueueInputOutcome.cfg",
			"packages/runtime/core/model/ObjectWitOutcome.tla",
			"packages/runtime/core/model/ObjectWitOutcome.cfg",
			"packages/runtime/core/model/BindleKvTimer.tla",
			"packages/runtime/core/model/BindleKvTimer.cfg",
			"packages/runtime/core/model/BindleQueueHost.cfg",
			"packages/runtime/core/model/QueueGrantMapping.tla",
			"packages/runtime/core/model/QueueGrantMapping.cfg",
			"packages/core/kernel/model/DurableQueue.tla",
			"packages/core/kernel/model/DurableQueue.cfg",
			"packages/core/kernel/model/AtomicQueueCas.tla",
			"packages/core/kernel/model/AtomicQueueCas.cfg",
			"packages/core/kernel/model/QueueCompaction.tla",
			"packages/core/kernel/model/QueueCompaction.cfg",
			"packages/core/kernel/model/MessagingExhaustion.tla",
			"packages/core/kernel/model/MessagingExhaustion.cfg",
			"packages/providers/iac/alchemy/model/RivetNamespace.cfg",
			"packages/providers/iac/alchemy/model/CloudflareGrant.tla",
			"packages/providers/iac/alchemy/model/CloudflareGrant.cfg",
			"packages/providers/iac/alchemy/model/CloudflareSecret.tla",
			"packages/providers/iac/alchemy/model/CloudflareSecret.cfg",
			"packages/providers/iac/alchemy/src/index.ts",
			"test/iac-alchemy-integration.test.ts",
			"packages/providers/iac/alchemy-rivet/src/index.ts",
			"packages/providers/iac/alchemy-rivet/model/RivetHttpTopicBus.tla",
			"packages/providers/iac/alchemy-rivet/model/RivetHttpTopicBus.cfg",
			"packages/providers/iac/alchemy-rivet/test/rivet-topic-bus-alchemy.test.ts",
			"packages/economics/dispatcher/model/IacRouting.tla",
			"packages/economics/dispatcher/src/iac-target-routing.ts",
			"packages/manifest/provider/src/billing.ts",
			"specs/specs.json",
			"scripts/checks/iac-models.ts",
			"scripts/checks/run-tla-suite.mts",
			"scripts/checks/specs-drift.mts",
			"scripts/lib/bounded-tlc.ts",
			"scripts/lib/tla-model-runner.mts",
			"scripts/test/bounded-tlc.test.ts",
			"scripts/test/tla-model-runner.test.ts",
			"scripts/test/pricing-workflow-model-trigger.test.ts",
			".github/workflows/pricing-ci.yml",
		])
			assert.ok(
				patterns.some((pattern) => matchesGlob(path, pattern)),
				path,
			);
	}
	const jobs = asObject(workflow.jobs);
	assert.equal(jobs?.route, undefined);
	const relay = asObject(jobs?.["relay-pricing-gate"]);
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
	assert.ok(
		pricingSteps?.some((step) =>
			asText(asObject(step)?.run)?.includes(
				"scripts/test/pricing-workflow-model-trigger.test.ts",
			),
		),
	);
	const testStep = pricingSteps
		?.map((step) => asText(asObject(step)?.run))
		.find((run) => run?.includes("pnpm exec turbo run build test"));
	assert.ok(testStep);
	const words = new Set(testStep.split(/\s+/u));
	for (const name of [
		"@hobo/economics-pricing",
		"@hobo/economics-broker",
		"@hobo/control-plane",
		"@hobo/core",
		"@hobo/runtime-core",
		"@hobo/runtime-rivet",
		"@hobo/testing-conformance",
		"@hobo/runtime-wit",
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
		pricingSteps?.findIndex((step) => {
			const run = asText(asObject(step)?.run);
			return (
				run?.includes("turbo run build") &&
				run.includes("--filter=@hobo/bindles") &&
				run.includes("--filter=@hobo/runtime-local")
			);
		}) ?? -1;
	assert.ok(integrationIndex >= 0, "Alchemy financial integration must run");
	assert.ok(
		prerequisitesIndex >= 0 && prerequisitesIndex < integrationIndex,
		"Alchemy integration prerequisites must build before the test",
	);
	const simulatorJob = asObject(jobs?.["aws-emulator"]);
	assert.deepEqual(asList(simulatorJob?.needs), ["relay-aws-emulator"]);
	assert.equal(asObject(jobs?.["relay-aws-emulator"])?.needs, undefined);
	assert.equal(
		asText(simulatorJob?.if),
		"${{ !cancelled() && needs.relay-aws-emulator.result == 'success' }}",
	);
	assert.equal(
		asText(simulatorJob?.["runs-on"]),
		"${{ needs.relay-aws-emulator.outputs.runner }}",
	);
	const simulatorSteps = asList(simulatorJob?.steps);
	const checkout = simulatorSteps?.find((step) =>
		asText(asObject(step)?.uses)?.startsWith("actions/checkout@"),
	);
	assert.equal(asObject(asObject(checkout)?.with)?.clean, false);
	const simulatorBuild =
		simulatorSteps?.findIndex((step) =>
			asText(asObject(step)?.run)?.includes("turbo run build"),
		) ?? -1;
	const simulatorTest =
		simulatorSteps?.findIndex((step) =>
			asText(asObject(step)?.run)?.includes(
				"pnpm --filter @hobo/yard-aws run test:aws-emulator",
			),
		) ?? -1;
	assert.ok(
		simulatorBuild >= 0 && simulatorTest > simulatorBuild,
		"official AWS emulator tests must run after their dependencies build",
	);
	for (const file of [
		"cloudflare-kv-wit.test.ts",
		"cloudflare-kv-workerd.test.ts",
		"cloudflare-native-kv.test.ts",
		"cloudflare-r2-wit.test.ts",
		"cloudflare-r2-workerd.test.ts",
	]) {
		const index =
			simulatorSteps?.findIndex((step) =>
				asText(asObject(step)?.run)?.includes(file),
			) ?? -1;
		assert.ok(
			index > simulatorBuild,
			`${file} must run after dependencies build`,
		);
	}
	const [gate, models, emulator] = pricingLanes as [
		(typeof pricingLanes)[number],
		(typeof pricingLanes)[number],
		(typeof pricingLanes)[number],
	];
	const modelSteps = asList(asObject(jobs?.["pricing-models"])?.steps);
	const modelCheck = modelSteps
		?.map(asObject)
		.find(
			(step) => asText(step?.name) === "Verify tool digest and check models",
		);
	assert.equal(
		asText(asObject(modelCheck?.env)?.JAVA_TOOL_OPTIONS),
		"-XX:ActiveProcessorCount=2",
	);
	for (const checker of [
		"scripts/test/bounded-tlc.test.ts",
		"scripts/test/tla-model-runner.test.ts",
		"scripts/checks/specs-drift.mts",
		"scripts/checks/iac-models.ts",
		"scripts/checks/durable-topic-model.ts",
		"scripts/checks/run-tla-suite.mts",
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
	const gateCommands = laneCommands(gate.script);
	assert.ok(
		gateCommands.includes(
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
	assert.match(gateSuite, / -- "\$@"$/u);
	assert.ok(
		gateCommands.includes("rivet_suite test/rivet-composed-live.test.ts"),
	);
	assert.ok(
		gateCommands.includes(
			"rivet_suite --exclude=test/rivet-composed-live.test.ts",
		),
	);
	const filters = (command: string) =>
		command.split(/\s+/u).filter((word) => word.startsWith("--filter="));
	assert.deepEqual(
		new Set([...filters(gateTest), ...filters(gateSuite)]),
		new Set([...words].filter((word) => word.startsWith("--filter="))),
	);
	assert.ok(gateTest.startsWith("HOBO_TEST_TIMEOUT=120000 "));
	assert.ok(gateSuite.startsWith("HOBO_TEST_TIMEOUT=120000 "));
	assert.ok(
		gateCommands.includes("pnpm --filter @hobo/runtime-wit run wit:check"),
	);
	const gatePrerequisites = gateCommands.findIndex(
		(command) =>
			command.includes("turbo run build") &&
			command.includes("--filter=@hobo/bindles") &&
			command.includes("--filter=@hobo/runtime-local"),
	);
	const gateIntegration = gateCommands.findIndex((command) =>
		command.includes("test/iac-alchemy-integration.test.ts"),
	);
	assert.ok(gatePrerequisites >= 0 && gatePrerequisites < gateIntegration);
	assert.equal(gate.needs.install, true);
	assert.equal(models.needs.java, true);
	assert.ok(
		models.script.includes(
			'export JAVA_TOOL_OPTIONS="-XX:ActiveProcessorCount=2 -Djava.io.tmpdir=$LANE_TMP"\n',
		),
	);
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
	assert.ok(
		emulatorCommands[emulatorBuild]?.includes("--filter=@hobo/yard-cloudflare"),
	);
	for (const file of [
		"cloudflare-kv-wit.test.ts",
		"cloudflare-kv-workerd.test.ts",
		"cloudflare-native-kv.test.ts",
		"cloudflare-r2-wit.test.ts",
		"cloudflare-r2-workerd.test.ts",
	])
		assert.ok(
			emulatorCommands.findIndex((command) => command.includes(file)) >
				emulatorBuild,
			`${file} must run after dependencies build`,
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
			"packages/testing/core/src/json.ts",
			"packages/manifest/trust/package.json",
			"packages/economics/broker/src/iac-target.ts",
			"packages/economics/backend-routing/src/index.ts",
			"apps/cli/package.json",
			"tools/schema-tools/package.json",
			"examples/durable-agent/package.json",
			"apps/site/package.json",
			"media/package.json",
			"external/ts-autocode",
			"pnpm-workspace.yaml",
			"test/iac-alchemy-core-boundary.test.ts",
		])
			assert.ok(
				patterns.some((pattern) => matchesGlob(path, pattern)),
				path,
			);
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
