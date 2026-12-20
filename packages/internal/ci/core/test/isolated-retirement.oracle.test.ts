import { clone, create } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import { LeaseSchema } from "../src/_generated/ci_pb.js";
import {
	isIsolatedRetirementTransition,
	validateIsolatedRetirementTransition,
} from "../src/isolated-retirement.js";

const start = "2026-10-30T12:00:00.000000002Z";
const later = "2026-10-30T12:00:01Z";
const eventNames = {
	stop: "ci.SandboxStopRequested",
	acknowledge: "ci.SandboxStopped",
	remove: "ci.SandboxRemoved",
};
const stageTransitions = {
	stop: { before: "running", after: "stopping" },
	acknowledge: { before: "stopping", after: "stopped" },
	remove: { before: "stopped", after: "stopped" },
};
type Action = keyof typeof stageTransitions;
const actions: Action[] = ["stop", "acknowledge", "remove"];
const changes = [
	"original",
	"native pipeline",
	"other provider",
	"unstarted hold",
	"wrong prior container",
	"unknown session",
	"before reservation by 1 ns",
	"bad timestamp",
	"unrelated event",
	"wrong retirement event",
	"wrong prior stage",
	"wrong next stage",
	"provider already stopped",
	"early billing receipt",
	"missing stop receipt",
	"other worker session",
	"rewrites reservation",
	"rewrites runner",
	"created stage",
	"registering stage",
	"starting stage",
] as const;
type Change = (typeof changes)[number];
const expected = (action: Action, change: Change) => {
	if (change === "original") return true;
	if (change === "missing stop receipt") return action !== "remove";
	return (
		action === "stop" &&
		["created stage", "registering stage", "starting stage"].includes(change)
	);
};
const law =
	"only the three prescribed container handoffs qualify as retirement";

oracleProperty({
	id: "ci-isolated-retirement-contract",
	owns: [
		"src/isolated-retirement.ts#isIsolatedRetirementTransition",
		"src/isolated-retirement.ts#validateIsolatedRetirementTransition",
	],
	law: {
		statement:
			"A retirement event for an existing isolated worker may request a stop, acknowledge a stop, or record removal. Each handoff has one allowed destination, requires its own prior stage and changes only the observed stage or final stop time. Other provider progress follows ordinary admission.",
		authority:
			"packages/internal/ci/README.md, exported isolated-retirement transition contract; packages/ci-gh-actions/src/isolated-worker/container-controller.ts, stop request, stop acknowledgement and removal",
		limits:
			"All three wire event kinds. One field, time, event or phase is varied independently; the durable store suite also exercises actual reservations and parent receipts.",
	},
	histories: actions.flatMap((action) =>
		changes.map((change) => ({ action, change })),
	),
	label: ({ action, change }) => `${action}, ${change}`,
	model({ action, change }) {
		const allowed = expected(action, change);
		return {
			eligible: allowed,
			handling: allowed
				? true
				: change === "other provider" || change === "unrelated event"
					? false
					: "rejected",
		};
	},
	driver({ action, change }, observe) {
		const stageTransition = stageTransitions[action];
		const before = create(LeaseSchema, {
			id: "host",
			provider: "hobo-box-worker",
			state: "running",
			createdAt: start,
			sandboxName: "hobo-host",
			sandboxSessionId: "observed-session",
			sandboxStage: stageTransition.before,
			reservedPaidMicros: 50,
		});
		let at = later;
		let event = eventNames[action];
		switch (change) {
			case "native pipeline":
				before.pipelineId = "compile";
				break;
			case "other provider":
				before.provider = "vercel";
				break;
			case "unstarted hold":
				before.state = "reserved";
				break;
			case "wrong prior container":
				before.sandboxName = "hobo-other";
				break;
			case "unknown session":
				before.sandboxSessionId = "";
				break;
			case "before reservation by 1 ns":
				at = "2026-10-30T12:00:00.000000001Z";
				break;
			case "bad timestamp":
				at = "broken";
				break;
			case "unrelated event":
				event = "ci.DispatchRequested";
				break;
			case "wrong retirement event":
				event = action === "remove" ? eventNames.stop : eventNames.remove;
				break;
			case "wrong prior stage":
				before.sandboxStage = "creating";
				break;
			case "provider already stopped":
				before.usageCompletedAt = start;
				break;
			case "created stage":
				before.sandboxStage = "created";
				break;
			case "registering stage":
				before.sandboxStage = "registering";
				break;
			case "starting stage":
				before.sandboxStage = "starting";
				break;
		}
		const after = clone(LeaseSchema, before);
		after.sandboxStage = stageTransition.after;
		after.usageCompletedAt = action === "remove" ? at : "";
		switch (change) {
			case "wrong next stage":
				after.sandboxStage = "creating";
				break;
			case "early billing receipt":
				after.usageCompletedAt = start;
				break;
			case "missing stop receipt":
				after.usageCompletedAt = "";
				break;
			case "other worker session":
				after.sandboxSessionId = "other-session";
				break;
			case "rewrites reservation":
				after.reservedPaidMicros = 0;
				break;
			case "rewrites runner":
				after.runnerId = 99;
				break;
		}
		const eligible = isIsolatedRetirementTransition(
			oracleProviders,
			before,
			after,
			event,
			at,
		);
		let handling: boolean | string;
		try {
			handling = validateIsolatedRetirementTransition(
				oracleProviders,
				before,
				after,
				event,
				at,
			);
		} catch (error) {
			if (
				!(error instanceof Error) ||
				error.message !== "invalid isolated retirement transition"
			)
				throw error;
			handling = "rejected";
		}
		observe("retirement", { eligible, handling });
	},
	check(_h, trace, owed) {
		return differs("retirement", law, trace[0]?.value, owed) ?? pass;
	},
	calibrations: [
		{
			name: "ordinary provider bookkeeping enters the exemption",
			law,
			history: { enumerated: 2 },
			corrupt: (trace) =>
				trace.map((e) => ({ ...e, value: { eligible: true, handling: true } })),
		},
	],
});
