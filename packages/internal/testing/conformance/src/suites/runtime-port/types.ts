import type {
	ActorHost,
	EventEnvelope,
	EventStore,
	FoldHandlers,
	FoldResult,
	Queue,
	VirtualClock,
} from "@hobo/core";

export const RUNTIME_PORT_CONFORMANCE_VERSION =
	"hobo.runtime-port-conformance/v1";

export interface ConformanceEventStore extends EventStore {
	fold<S>(
		streamId: string,
		opts: { initialState: S; handlers: FoldHandlers<S> },
	): Promise<FoldResult<S>>;
}

export interface RuntimeDurabilityBackend {
	readonly name: string;
	readonly eventStore: ConformanceEventStore;
	readonly queue: Queue;
	readonly clock: VirtualClock;
	readonly actorHost: ActorHost;
}

// domain-view:
export interface ConformanceCheckResult {
	readonly checkId: string;
	readonly port: string;
	readonly tag: "local";
	readonly status: "pass" | "fail";
}

// domain-view:
export interface ConformanceFailure {
	readonly checkId: string;
	readonly message: string;
}

// domain-view:
export interface RuntimePortConformanceReport {
	readonly contract: typeof RUNTIME_PORT_CONFORMANCE_VERSION;
	readonly backend: string;
	readonly status: "pass" | "fail";
	readonly checks: readonly ConformanceCheckResult[];
	readonly failures: readonly ConformanceFailure[];
	readonly coverage: {
		readonly local: {
			readonly status: "pass" | "fail";
			readonly passed: number;
			readonly failed: number;
			readonly total: number;
		};
	};
}

export async function readEventStream(
	store: EventStore,
	streamId: string,
): Promise<EventEnvelope[]> {
	const events: EventEnvelope[] = [];
	for await (const event of store.read(streamId)) {
		events.push(event);
	}
	return events;
}
