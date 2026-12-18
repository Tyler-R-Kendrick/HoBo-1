import {
	createWorkflowEngine,
	defineWorkflow,
	workflowName,
	workflowRunId,
} from "../src/index.js";
import { assertReplayEqualsLive } from "../src/replay/equivalence.js";
import { replayRun } from "../src/replay/replayer.js";
import { createInMemoryEventStore } from "../src/replay/store.js";

export async function unparsedWorkflowIdentitiesDoNotCompile() {
	// @ts-expect-error
	defineWorkflow({ name: "", run: () => null });
	// @ts-expect-error
	createWorkflowEngine({ seed: "" });
	const engine = createWorkflowEngine();
	const definition = defineWorkflow({
		name: workflowName("checkout"),
		run: () => null,
	});
	// @ts-expect-error
	await engine.start(definition, null, { runId: "run-1" });
	// @ts-expect-error
	await engine.resume(definition, 1, null);
	// @ts-expect-error
	await engine.journal("");
	const replayDefinition = {
		name: workflowName("checkout"),
		initialState: () => null,
		execute: () => null,
	};
	// @ts-expect-error
	await replayRun(createInMemoryEventStore(), "run-1", replayDefinition, null);
	await replayRun(
		createInMemoryEventStore(),
		workflowRunId("run-1"),
		replayDefinition,
		null,
		// @ts-expect-error
		{ seed: "" },
	);
	assertReplayEqualsLive({
		events: [],
		fold: (state: number) => state,
		initialState: 0,
		// @ts-expect-error
		runId: "",
	});
}
