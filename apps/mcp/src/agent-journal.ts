import { createHash } from "node:crypto";
import type { EventEnvelope } from "@hobo/core";
import { isJsonNumber } from "@hobo-labs/core/json-value";
import { parseObservationRow } from "./_generated/cue/mcp_observations/parse.js";
import type { ObservationRow } from "./_generated/cue/mcp_observations/types.js";
import type { AuthContext } from "./auth.js";
import type { ObservationProjections } from "./observations.js";

type Task = {
	tenant: string;
	role: string;
	version: string;
	policy: string;
	trigger: string;
	revision: string;
};
type Checkpoint = {
	sequence: number;
	epoch: number;
	taskDigest: string;
	eventDigest: string;
	state: string;
};
type Source = "agent-activity" | "agent-usage" | "agent-deliveries";
type Reader<T> = (signal: AbortSignal) => Promise<readonly T[]>;
type Dispatch = Pick<
	EventEnvelope,
	"tenant" | "seq" | "type" | "meta" | "data"
>;

type Definition = {
	role: string;
	version: string;
	profile: string;
	capabilities?: readonly string[];
};
type Attempt = {
	taskDigest: string;
	epoch: number;
	attempt: number;
	adapter: string;
	model: string;
	inputTokens: number;
	outputTokens: number;
};
type Operation = {
	taskDigest: string;
	policy: string;
	operationDigest: string;
	decisionDigest: string;
	proposalDigest: string;
	receiptDigest?: string;
	state: string;
};
export type AgentJournalHost<T extends Task, C extends Checkpoint> = Readonly<{
	task: T;
	definition: Definition;
	observedAtMs: number;
	authorize(auth: AuthContext, taskDigest: string): boolean;
	runtime: {
		initialAgentCheckpoint(task: T): C;
		parseAgentDefinition(value: Definition): Definition;
		parseAgentCheckpoint(value: Checkpoint): Checkpoint;
		parseAgentAttempt(value: Attempt): Attempt;
		parseAgentDelivery(value: Dispatch["data"]): {
			taskDigest: string;
			worker: string;
			epoch: number;
			leaseUntil: number;
		};
		parseAgentOperation(value: Operation): Operation;
	};
	history: {
		inspect(): Promise<Checkpoint>;
		consume(after: C, limit: number): Promise<readonly Checkpoint[]>;
	};
	attempts?: Reader<Attempt>;
	deliveries?: Reader<Dispatch>;
	operations?: Reader<Operation>;
}>;

function ensure(ok: boolean): asserts ok {
	if (!ok) throw new Error("Agent observation unavailable");
}
function digest(...values: readonly unknown[]) {
	return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}
function bounded<T>(rows: readonly T[]) {
	ensure(rows.length <= 100);
	return rows;
}
function status(state: string): ObservationRow["state"] {
	switch (state) {
		case "queued":
		case "waiting":
		case "suspended":
		case "proposed":
		case "ready":
			return "pending";
		case "authorizing":
		case "running":
		case "executing":
		case "verifying":
			return "running";

		case "denied":
			return "denied";
		case "failed":
		case "expired":
			return "failed";
		case "completed":
			return "resolved";
		default:
			return "unknown";
	}
}

export function createAgentProjections<T extends Task, C extends Checkpoint>(
	auth: AuthContext,
	host: AgentJournalHost<T, C>,
): ObservationProjections {
	const {
		runtime,
		history,
		authorize,
		observedAtMs,
		attempts,
		deliveries,
		operations,
	} = host;
	const grant = auth.monitoring;
	const task = Object.freeze({ ...host.task });
	const initial = Object.freeze({ ...runtime.initialAgentCheckpoint(task) });
	const traceRef = initial.taskDigest;
	ensure(
		!!grant &&
			auth.tenant === task.tenant &&
			authorize(auth, traceRef) === true,
	);
	const role = runtime.parseAgentDefinition(host.definition);
	ensure(task.role === role.role && task.version === role.version);
	const serviceRef = digest(
		traceRef,
		role.role,
		role.version,
		role.profile,
		role.capabilities,
	);
	const revisionRef = digest(traceRef, task.revision);
	const projections: ObservationProjections = {};
	function bind(
		source: Source,
		read: (signal: AbortSignal, check: () => void) => Promise<ObservationRow[]>,
	) {
		if (!grant.permits(auth, source)) return;
		let fingerprint: string | undefined;
		projections[source] = async (request) => {
			const { signal, after, limit } = request;
			const check = () => {
				signal.throwIfAborted();
				ensure(
					request.tenant === auth.tenant &&
						request.subject === auth.subject &&
						request.principal === auth.principal &&
						request.grantVersion === grant.version &&
						request.cwd === grant.cwd &&
						request.camp === grant.camp &&
						grant.permits(auth, source) &&
						authorize(auth, traceRef) === true,
				);
			};
			check();
			const records = await read(signal, check);
			check();
			ensure(!after || after < records.length);
			const current = digest(records);
			ensure(!fingerprint || current === fingerprint);
			fingerprint = current;
			return {
				rows: records.slice(after, after + limit),
				more: records.length > after + limit,
			};
		};
	}
	bind("agent-activity", async (signal, check) => {
		const checkpoints = bounded(await history.consume(initial, 100));
		check();

		let parentRef = digest(traceRef, task.trigger);
		const rows = [initial, ...checkpoints].map((value, i) => {
			const cp = runtime.parseAgentCheckpoint(value);
			ensure(cp.taskDigest === traceRef && cp.sequence === i + 1);
			const row = parseObservationRow({
				seq: cp.sequence,
				state: status(cp.state),
				agentPhase: cp.state,
				observedAtMs,
				traceRef,
				serviceRef,
				revisionRef,
				parentRef,
				spanRef: cp.eventDigest,
				evidence: cp.eventDigest,
			});
			parentRef = cp.eventDigest;
			return row;
		});
		const head = runtime.parseAgentCheckpoint(await history.inspect());
		check();
		ensure(
			head.taskDigest === traceRef &&
				head.sequence === rows.length &&
				head.eventDigest === parentRef,
		);
		if (operations) {
			const entries = bounded(await operations(signal));
			check();
			for (const entry of entries) {
				const op = runtime.parseAgentOperation(entry);
				ensure(
					op.taskDigest === traceRef &&
						op.policy === task.policy &&
						(op.state === "confirmed") === (op.receiptDigest !== undefined),
				);
				rows.push(
					parseObservationRow({
						seq: rows.length + 1,
						state: op.state === "confirmed" ? "resolved" : "pending",
						observedAtMs,
						traceRef,
						serviceRef,
						revisionRef,
						parentRef: op.proposalDigest,
						spanRef: op.operationDigest,
						baselineRef: op.decisionDigest,
						evidence: digest(
							traceRef,
							op.operationDigest,
							op.decisionDigest,
							op.state,
							op.receiptDigest,
						),
					}),
				);
			}
		}
		return rows;
	});
	if (attempts)
		bind("agent-usage", async (signal, check) => {
			const records = bounded(await attempts(signal));
			check();
			const seen = new Set<string>();
			return records.map((record, i) => {
				const a = runtime.parseAgentAttempt(record);
				const spanRef = digest(traceRef, a.epoch, a.attempt);
				ensure(a.taskDigest === traceRef && !seen.has(spanRef));
				seen.add(spanRef);
				const serviceRef = digest(traceRef, a.adapter, a.model);
				return parseObservationRow({
					seq: i + 1,
					observedAtMs,
					state: "unknown",
					traceRef,
					serviceRef,
					spanRef,
					amount: a.inputTokens + a.outputTokens,
					unit: "1",
					evidence: digest(spanRef, serviceRef, a.inputTokens, a.outputTokens),
				});
			});
		});
	if (deliveries)
		bind("agent-deliveries", async (signal, check) => {
			const records = bounded(await deliveries(signal));
			check();
			let seq = 0;
			return records.map((record, i) => {
				const d = runtime.parseAgentDelivery(record.data);
				const at = record.meta?.at;
				ensure(
					record.tenant === task.tenant &&
						d.taskDigest === traceRef &&
						Number.isSafeInteger(record.seq) &&
						record.seq > seq &&
						isJsonNumber(at) &&
						at > 0 &&
						at <= observedAtMs,
				);
				seq = record.seq;
				const state = deliveryStatus(record.type);
				const serviceRef = digest(traceRef, d.worker);
				const spanRef = digest(traceRef, d.epoch, d.leaseUntil, serviceRef);
				return parseObservationRow({
					seq: i + 1,
					observedAtMs: at,
					state,
					traceRef,
					spanRef,
					serviceRef,
					evidence: digest(spanRef, seq, record.type, at),
				});
			});
		});
	return projections;
}
function deliveryStatus(type: string): ObservationRow["state"] {
	switch (type) {
		case "agent.WorkLeased":
			return "running";
		case "agent.WorkFailed":
			return "failed";
		case "agent.WorkDeferred":
			return "pending";
		case "agent.WorkCompleted":
			return "resolved";
		default:
			throw new Error("Unsupported dispatch record");
	}
}
