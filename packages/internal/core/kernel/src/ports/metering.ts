import type { TenantId } from "./tenant.js";

export type UsageEventType = `${string}.${string}`;

export interface UsageEvent {
	readonly tenantId: TenantId;
	readonly eventType: UsageEventType;
	readonly resource: string;
	readonly quantity: number;
	readonly unit: string;
	readonly timestamp: string;
	readonly metadata?: Readonly<Record<string, string | number | boolean>>;
}

export interface MeteringSink {
	readonly sinkId: string;
	emit(event: UsageEvent): Promise<void> | void;
}

export interface MeteringBus {
	readonly emit: (event: UsageEvent) => Promise<void>;
	readonly addSink: (sink: MeteringSink) => void;
	readonly removeSink: (sinkId: string) => void;
	readonly listSinks: () => readonly MeteringSink[];
}

export function createUsageEvent(input: {
	readonly tenantId: TenantId;
	readonly eventType: UsageEventType;
	readonly resource: string;
	readonly quantity?: number;
	readonly unit?: string;
	readonly metadata?: Readonly<Record<string, string | number | boolean>>;
	readonly timestamp?: string;
}): UsageEvent {
	return {
		tenantId: input.tenantId,
		eventType: input.eventType,
		resource: input.resource,
		quantity: input.quantity ?? 1,
		unit: input.unit ?? "count",
		timestamp: input.timestamp ?? new Date().toISOString(),
		...(input.metadata !== undefined
			? { metadata: input.metadata }
			: undefined),
	};
}

export function createMeteringBus(
	initial: readonly MeteringSink[] = [],
): MeteringBus {
	const sinks = new Map<string, MeteringSink>();
	for (const sink of initial) sinks.set(sink.sinkId, sink);

	return {
		async emit(event) {
			await Promise.all(
				[...sinks.values()].map(async (sink) => {
					await sink.emit(event);
				}),
			);
		},
		addSink(sink) {
			sinks.set(sink.sinkId, sink);
		},
		removeSink(sinkId) {
			sinks.delete(sinkId);
		},
		listSinks() {
			return [...sinks.values()];
		},
	};
}
