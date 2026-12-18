import { createHash } from "node:crypto";
import { parseAgentCheckpoint } from "./_generated/cue/data_models/parse.js";
import type {
	AgentCheckpoint,
	AgentTask,
} from "./_generated/cue/data_models/types.js";
import { agentTaskDigest } from "./agent-task.js";
import { FatalError } from "./errors.js";

type Phase = AgentCheckpoint["state"];
const terminal: readonly Phase[] = [
	"cancelled",
	"denied",
	"expired",
	"failed",
	"superseded",
];
const transitions = {
	cancelled: [],
	denied: [],
	expired: [],
	failed: [],
	completed: [],
	superseded: [],
	queued: ["authorizing"],
	authorizing: ["waiting", "ready", "suspended"],
	waiting: ["authorizing"],
	ready: ["running", "suspended"],
	running: ["proposed", "suspended"],
	suspended: ["authorizing"],
	proposed: ["executing", "completed", "suspended"],
	executing: ["verifying"],
	verifying: ["completed"],
} satisfies Record<Phase, readonly Phase[]>;

export function initialAgentCheckpoint(task: AgentTask) {
	const taskDigest = agentTaskDigest(task);
	return parseAgentCheckpoint({
		taskDigest,
		epoch: 1,
		sequence: 1,
		state: "queued",
		eventDigest: taskDigest,
	});
}

export function advanceAgentCheckpoint(
	head: AgentCheckpoint,
	expected: AgentCheckpoint,
	state: Phase,
	factDigest: string,
) {
	const previous = parseAgentCheckpoint(head);
	const cursor = parseAgentCheckpoint(expected);
	if (
		previous.taskDigest !== cursor.taskDigest ||
		previous.epoch !== cursor.epoch ||
		previous.sequence !== cursor.sequence ||
		previous.eventDigest !== cursor.eventDigest ||
		previous.state !== cursor.state
	)
		throw new FatalError("stale agent checkpoint");
	const allowed: readonly Phase[] = transitions[previous.state];
	if (
		allowed.length === 0 ||
		(!allowed.includes(state) &&
			(!terminal.includes(state) ||
				previous.state === "executing" ||
				previous.state === "verifying"))
	)
		throw new FatalError("invalid agent transition");
	const epoch =
		previous.epoch +
		Number(previous.state === "suspended" && state === "authorizing");
	const sequence = previous.sequence + 1;
	const fact = parseAgentCheckpoint({
		...previous,
		state,
		epoch,
		sequence,
		eventDigest: factDigest,
	});
	const eventDigest = createHash("sha256")
		.update(
			JSON.stringify([
				previous.taskDigest,
				previous.eventDigest,
				epoch,
				sequence,
				state,
				fact.eventDigest,
			]),
		)
		.digest("hex");
	return parseAgentCheckpoint({ ...fact, eventDigest });
}
