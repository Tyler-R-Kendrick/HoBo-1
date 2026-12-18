import type { ParsedObservationPage } from "@hobo/mcp/observations";
import {
	type ParsedWidgetView,
	parseWidgetView,
	type WidgetView,
} from "@hobo/ui-widgets";

type Tone = "ok" | "warn" | "error" | "neutral";
type Row = NonNullable<ParsedObservationPage["rows"]>[number];

const STATE_TONES = {
	healthy: "ok",
	resolved: "ok",
	allowed: "ok",
	running: "ok",
	pending: "warn",
	unknown: "neutral",
	unhealthy: "error",
	failed: "error",
	denied: "error",
} as const satisfies Readonly<Record<Row["state"], Tone>>;

const RANK = {
	neutral: 0,
	ok: 1,
	warn: 2,
	error: 3,
} as const satisfies Readonly<Record<Tone, number>>;

function rowTone(row: Row): Tone {
	if (row.severity === "error") return "error";
	if (row.severity === "warn") return "warn";
	return STATE_TONES[row.state];
}

function headline(rows: readonly Row[]): string {
	if (rows.length === 0) return "No observations";
	const counts = new Map<string, number>();
	for (const row of rows)
		counts.set(row.state, (counts.get(row.state) ?? 0) + 1);
	return [...counts]
		.map(([state, count]) => `${count} ${state}`)
		.join(" · ")
		.slice(0, 80);
}

function label(row: Row): string {
	return `${row.state.charAt(0).toUpperCase()}${row.state.slice(1)}`;
}

function detail(row: Row): string {
	const amount =
		row.amount === undefined
			? undefined
			: `${row.amount}${row.unit && row.unit !== "1" ? ` ${row.unit}` : ""}`;
	return [row.metric, row.agentPhase, amount]
		.filter((part) => part !== undefined)
		.join(" · ");
}

export function observationView(
	page: ParsedObservationPage,
	receivedAtMs: number,
): ParsedWidgetView {
	const rows = page.rows ?? [];
	const amounts = rows.flatMap((row) =>
		row.amount === undefined ? [] : [row.amount],
	);
	const unit = rows.find((row) => row.unit !== undefined)?.unit;
	const tone = rows
		.map(rowTone)
		.reduce<Tone>(
			(worst, next) => (RANK[next] > RANK[worst] ? next : worst),
			"neutral",
		);
	const view: WidgetView = {
		observedAtMs: rows.reduce(
			(latest, row) => Math.max(latest, row.observedAtMs),
			rows.length === 0 ? receivedAtMs : 0,
		),
		tone,
		headline: headline(rows),
		value: amounts.at(-1) ?? rows.length,
		points: amounts.slice(-120),
		items: rows.slice(-50).map((row) => ({
			label: label(row),
			detail: detail(row),
			tone: rowTone(row),
		})),
	};
	if (unit !== undefined && amounts.length > 0) view.unit = unit;
	return parseWidgetView(view);
}
