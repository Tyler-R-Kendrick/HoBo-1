import type { ParsedAction } from "./_generated/cue/dashboard_widgets/parse.js";
import type {
	Widget,
	WidgetView,
} from "./_generated/cue/dashboard_widgets/types.js";

function Sparkline({ points }: { points: readonly number[] }) {
	if (points.length < 2) return null;
	const low = Math.min(...points);
	const range = Math.max(...points) - low || 1;
	const path = points
		.map((point, index) => {
			const x = (index / (points.length - 1)) * 100;
			const y = 30 - ((point - low) / range) * 30;
			return `${index === 0 ? "M" : "L"}${x.toFixed(2)},${y.toFixed(2)}`;
		})
		.join(" ");
	return (
		<svg
			data-slot="sparkline"
			viewBox="0 0 100 30"
			preserveAspectRatio="none"
			role="img"
			aria-label="Trend"
		>
			<path
				d={path}
				fill="none"
				stroke="currentColor"
				strokeWidth="2"
				vectorEffect="non-scaling-stroke"
			/>
		</svg>
	);
}

function Body({ kind, view }: { kind: Widget["kind"]; view: WidgetView }) {
	switch (kind) {
		case "status":
			return <p data-slot="widget-headline">{view.headline ?? "Unknown"}</p>;
		case "count":
			return (
				<p data-slot="widget-value">
					{view.value ?? "–"}
					{view.unit && view.unit !== "1" ? ` ${view.unit}` : ""}
				</p>
			);
		case "timeseries":
			return (
				<>
					<p data-slot="widget-value">{view.value ?? "–"}</p>
					<Sparkline points={view.points ?? []} />
				</>
			);
		case "table":
		case "log":
			if (!view.items?.length)
				return <p data-slot="widget-empty">None reported</p>;
			return (
				<ul data-slot={`widget-${kind}`}>
					{view.items.map((item, index) => (
						<li
							key={`${index}-${item.label}`}
							data-tone={item.tone ?? "neutral"}
						>
							<span data-slot="item-label">{item.label}</span>
							{item.detail ? (
								<span data-slot="item-detail">{item.detail}</span>
							) : null}
						</li>
					))}
				</ul>
			);
	}
}

export function WidgetFrame({
	widget,
	view,
}: {
	widget: Widget;
	view: WidgetView | undefined;
}) {
	return (
		<article
			data-slot="widget"
			data-kind={widget.kind}
			data-tone={view?.tone ?? "neutral"}
			aria-busy={view ? undefined : true}
			style={{ gridColumn: `span ${widget.span ?? 1}` }}
		>
			<h3 data-slot="widget-title">{widget.title}</h3>
			{view ? (
				<>
					<Body kind={widget.kind} view={view} />
					<time
						data-slot="widget-freshness"
						dateTime={new Date(view.observedAtMs).toISOString()}
					>
						Updated{" "}
						{new Date(view.observedAtMs).toLocaleTimeString([], {
							hour: "numeric",
							minute: "2-digit",
						})}
					</time>
				</>
			) : (
				<p data-slot="widget-loading">Loading</p>
			)}
		</article>
	);
}

export function ActionButton({
	action,
	onAction,
}: Readonly<{
	action: ParsedAction;
	onAction: ((action: ParsedAction) => void) | undefined;
}>) {
	return (
		<button
			type="button"
			data-slot="action"
			data-tool={action.tool}
			title={action.summary}
			disabled={onAction === undefined}
			onClick={() => onAction?.(action)}
		>
			{action.title}
		</button>
	);
}
