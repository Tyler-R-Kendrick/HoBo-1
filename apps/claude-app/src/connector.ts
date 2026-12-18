import {
	type ParsedObservationPage,
	parseObservationPage,
} from "@hobo/mcp/observations";
import {
	type ParsedSourceStatus,
	parseSourceStatus,
} from "./_generated/cue/claude_app/parse.js";
import type { SourceStatus } from "./_generated/cue/claude_app/types.js";

export const MONITOR_SERVER = "host:hobo-monitor";
export const MONITOR_TOOLS = [
	"monitoring-health",
	"monitoring-incidents",
	"monitoring-releases",
] as const;

export type ToolResult = Readonly<{
	payload?: unknown;
	cache?: Readonly<{ storedAt: number }>;
}>;

export type WatchEvent =
	| Readonly<{ type: "data"; result: ToolResult }>
	| Readonly<{ type: "error"; error: Readonly<{ code: string }> }>;

export type ObservationWatcher = Readonly<{
	watchTool(
		server: string,
		tool: string,
		input: Readonly<Record<string, never>>,
		handler: (event: WatchEvent) => void,
		options?: Readonly<{ refetchInterval?: number }>,
	): () => void;
}>;

export type SourceUpdate = Readonly<{
	status: ParsedSourceStatus;
	page?: ParsedObservationPage;
}>;

const OFFLINE = new Set(["server_not_connected", "not_in_manifest"]);

const DENIALS = new Set([
	"needs_reauth",
	"selection_required",
	"blocked_by_policy",
	"approval_required",
	"held_export",
	"not_granted",
	"capability_disabled",
	"capability_removed",
]);

const REFETCH_MS = 60_000;

function parsePage(result: ToolResult): ParsedObservationPage | undefined {
	try {
		return parseObservationPage(result.payload);
	} catch {
		return undefined;
	}
}

export function watchObservation(
	mcp: ObservationWatcher,
	widget: Readonly<{ id: string; source: string }>,
	emit: (update: SourceUpdate) => void,
	server: string = MONITOR_SERVER,
): () => void {
	const base = { widgetId: widget.id, source: widget.source, server };
	emit({ status: parseSourceStatus({ ...base, state: "connecting" }) });
	return mcp.watchTool(
		server,
		widget.source,
		{},
		(event) => {
			if (event.type === "data") {
				const page = parsePage(event.result);
				if (!page) {
					emit({
						status: parseSourceStatus({
							...base,
							state: "invalid",
							reason: "not an observation page",
						}),
					});
					return;
				}
				const status: SourceStatus = { ...base, state: "live" };
				const storedAtMs = event.result.cache?.storedAt;
				if (storedAtMs !== undefined) status.storedAtMs = storedAtMs;
				emit({ status: parseSourceStatus(status), page });
				return;
			}
			const { code } = event.error;
			emit({
				status: parseSourceStatus({
					...base,
					state: OFFLINE.has(code)
						? "unavailable"
						: DENIALS.has(code)
							? "denied"
							: "stale",
					reason: code.slice(0, 64),
				}),
			});
		},
		{ refetchInterval: REFETCH_MS },
	);
}
