import {
	parseAgentCheckpoint,
	parseAgentTask,
} from "./_generated/cue/data_models/parse.js";
import type {
	AgentCheckpoint,
	AgentTask,
} from "./_generated/cue/data_models/types.js";
import {
	advanceAgentCheckpoint,
	initialAgentCheckpoint,
} from "./agent-checkpoint.js";
import { FatalError } from "./errors.js";
import { nextEnvelope } from "./replay/recorder.js";
import type { EventStoreWriter } from "./replay/store.js";
import type { EventEnvelope } from "./replay/types.js";

type State = AgentCheckpoint["state"];
type Access = "inspect" | "advance" | "consume";
export interface AgentHistoryPorts {
	store: EventStoreWriter;
	nowMs(): number;
	authorize(task: Readonly<AgentTask>, access: Access): boolean;
}

const version = "agent.checkpoint.v2";
const legacy = "agent.checkpoint.v1";

function restore(
	stream: string,
	initial: AgentCheckpoint,
	events: readonly EventEnvelope[],
) {
	const snapshots = [initial];
	let head = initial;
	let upgraded = false;
	for (const event of events) {
		if (
			event.streamId !== stream ||
			event.seq !== head.sequence ||
			(event.type !== version && (event.type !== legacy || upgraded))
		)
			throw new FatalError("invalid checkpoint stream");
		const saved = parseAgentCheckpoint(event.data);
		upgraded = event.type === version;
		const fact = upgraded ? event.meta?.factDigest : saved.eventDigest;
		const evidence = parseAgentCheckpoint({ ...saved, eventDigest: fact });
		const next = advanceAgentCheckpoint(
			head,
			head,
			saved.state,
			evidence.eventDigest,
		);
		if (
			saved.epoch !== next.epoch ||
			saved.sequence !== next.sequence ||
			saved.taskDigest !== next.taskDigest ||
			event.id !== next.eventDigest ||
			(upgraded && saved.eventDigest !== next.eventDigest)
		)
			throw new FatalError("corrupt agent checkpoint");
		snapshots.push(next);
		head = next;
	}
	return { head, snapshots };
}

export function createAgentHistory(ports: AgentHistoryPorts, task: AgentTask) {
	const binding = Object.freeze({ ...parseAgentTask(task) });
	const initial = initialAgentCheckpoint(binding);
	const stream = `agent/history/${initial.taskDigest}`;
	function check(access: Access) {
		if (ports.authorize(binding, access) !== true)
			throw new FatalError("agent history denied");
	}
	async function read(access: Access) {
		check(access);
		const events = await ports.store.readStream(stream);
		check(access);
		return restore(stream, initial, events);
	}
	return {
		async inspect() {
			const { head } = await read("inspect");
			return { ...head };
		},
		async advance(expected: AgentCheckpoint, state: State, factDigest: string) {
			const cursor = { ...parseAgentCheckpoint(expected) };
			const { head } = await read("advance");
			const now = ports.nowMs();
			if (
				!Number.isSafeInteger(now) ||
				now <= 0 ||
				(state === "expired" && now < binding.deadline) ||
				(now >= binding.deadline &&
					head.state !== "executing" &&
					head.state !== "verifying" &&
					state !== "expired" &&
					state !== "cancelled")
			)
				throw new FatalError("agent checkpoint deadline");
			const next = advanceAgentCheckpoint(head, cursor, state, factDigest);
			const envelope = nextEnvelope(
				stream,
				head.sequence,
				version,
				Object.freeze({ ...next }),
				{
					id: next.eventDigest,
					meta: Object.freeze({ factDigest }),
				},
			);
			await ports.store.append(envelope, head.sequence - 1);
			check("advance");
			return next;
		},
		async consume(after: AgentCheckpoint, limit: number) {
			const cursor = { ...parseAgentCheckpoint(after) };
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
				throw new FatalError("invalid agent page size");
			const { snapshots } = await read("consume");
			const seen = snapshots[cursor.sequence - 1];
			if (
				!seen ||
				seen.taskDigest !== cursor.taskDigest ||
				seen.eventDigest !== cursor.eventDigest ||
				seen.epoch !== cursor.epoch ||
				seen.state !== cursor.state
			)
				throw new FatalError("invalid agent cursor");
			return snapshots.slice(cursor.sequence, cursor.sequence + limit);
		},
	};
}

import type { AppendOptions, EventStore } from "@hobo/core";
import { cloneAsJson, isJsonString } from "./json.js";

export function createAgentEventStore(
	store: EventStore,
	options: Omit<AppendOptions, "expectedSeq">,
): EventStoreWriter {
	const authority = structuredClone(options);
	async function readStream(stream: string) {
		const entries: EventEnvelope[] = [];
		for await (const row of store.read(stream)) {
			const id = row.meta?.agentEventId;
			if (
				row.tenant !== authority.tenant ||
				row.project !== authority.project ||
				row.streamId !== stream ||
				row.seq !== entries.length + 1 ||
				!(
					(row.type === "agent.CheckpointAdvanced" &&
						(row.v === 1 || row.v === 2)) ||
					(row.type === "agent.OperationRecorded" && row.v === 1)
				) ||
				!isJsonString(id) ||
				!id
			)
				throw new FatalError("agent stream binding denied");
			entries.push(
				nextEnvelope(
					stream,
					row.seq,
					row.type === "agent.OperationRecorded"
						? "agent.operation.v1"
						: row.v === 2
							? version
							: legacy,
					cloneAsJson(row.data),
					{
						id,
						meta: { ...row.meta },
						ts: row.ts,
					},
				),
			);
		}
		return entries;
	}
	return {
		readStream,
		async readBySeq(stream, seq) {
			return (await readStream(stream))[seq - 1] ?? null;
		},
		async append(event, expectedSeq) {
			if (
				expectedSeq === undefined ||
				expectedSeq !== event.seq - 1 ||
				(event.type !== version && event.type !== "agent.operation.v1")
			)
				throw new FatalError("invalid agent append");
			const type =
				event.type === version
					? "agent.CheckpointAdvanced"
					: "agent.OperationRecorded";
			const v = event.type === version ? 2 : 1;
			const result = await store.append(
				event.streamId,
				[
					{
						type,
						v,
						data: event.data,
						meta: { ...event.meta, agentEventId: event.id },
					},
				],
				{ ...authority, expectedSeq },
			);
			const row = result.appended[0];
			if (
				result.appended.length !== 1 ||
				result.deduped.length !== 0 ||
				row?.streamId !== event.streamId ||
				row.seq !== event.seq ||
				row.type !== type ||
				row.v !== v ||
				row.tenant !== authority.tenant ||
				row.project !== authority.project ||
				row.meta?.agentEventId !== event.id
			)
				throw new FatalError("agent append outcome unknown");
		},
	};
}
