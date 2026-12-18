const WIDGETS = [
	["health", "status", "monitoring-health", "Service health", 1],
	["incidents", "table", "monitoring-incidents", "Open incidents", 3],
	["releases", "table", "monitoring-releases", "Deployments", 4],
	["slo", "timeseries", "monitoring-slo", "Service levels", 2],
	["alerts", "count", "monitoring-alerts", "Alerts", 2],
	["logs", "log", "monitoring-logs", "Logs", 4],
] as const;

export const DEFAULT_TITLE = "Overview";

function program(widgets: readonly (typeof WIDGETS)[number][]): string {
	return [
		`root = Dashboard("${DEFAULT_TITLE}", [${widgets.map(([id]) => id).join(", ")}])`,
		...widgets.map(
			([id, kind, source, title, span]) =>
				`${id} = Widget("${id}", "${kind}", "${source}", "${title}", ${span})`,
		),
	].join("\n");
}

export const DEFAULT_DASHBOARD = program(WIDGETS);

export function defaultDashboard(
	servedTools: Iterable<string>,
): string | undefined {
	const served = new Set(servedTools);
	const kept = WIDGETS.filter(([, , source]) => served.has(source));
	return kept.length > 0 ? program(kept) : undefined;
}
