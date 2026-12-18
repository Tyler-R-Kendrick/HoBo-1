import { expect, it } from "vitest";
import {
	workflowName,
	workflowRunId,
	workflowSeed,
} from "../../src/workflow-identity.js";

it("parses workflow names, run IDs and seeds only from non-empty strings", () => {
	expect(workflowName("checkout")).toBe("checkout");
	expect(workflowRunId("run-1")).toBe("run-1");
	expect(workflowSeed("seed")).toBe("seed");
	expect(() => workflowName("")).toThrow(
		"workflow name must be a non-empty string",
	);
	expect(() => workflowRunId("")).toThrow(
		"workflow runId must be a non-empty string",
	);
	expect(() => workflowSeed("")).toThrow(
		"workflow seed must be a non-empty string",
	);
});
