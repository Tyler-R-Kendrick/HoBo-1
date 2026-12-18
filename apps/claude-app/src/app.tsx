import {
	composeDashboard,
	createWidgetLibrary,
	type ParsedAction,
	type ParsedWidgetView,
} from "@hobo/ui-widgets";
import { Renderer } from "@openuidev/react-lang";
import { useEffect, useMemo, useState } from "react";
import { ActionConfirm } from "./action-confirm.js";
import type { ActionCaller } from "./actions.js";
import {
	MONITOR_SERVER,
	type ObservationWatcher,
	type SourceUpdate,
	watchObservation,
} from "./connector.js";
import { DEFAULT_DASHBOARD } from "./default-dashboard.js";
import type { DesktopBridge } from "./desktop.js";
import { DesktopAlerts } from "./desktop-alerts.js";
import { observationView } from "./observation-view.js";

type Tracked = Readonly<{
	status: SourceUpdate["status"];
	page: SourceUpdate["page"] | undefined;
	receivedAtMs: number;
}>;

type Updates = ReadonlyMap<string, Tracked>;

const SERVER_CONFIG = `{
  "mcpServers": {
    "hobo-monitor": {
      "command": "hobo-mcp",
      "args": ["--monitor", "/absolute/path/to/your/project"]
    }
  }
}`;

const NOTICES = {
	invalid:
		"HoBo Monitor answered with data this page cannot read. Update hobo-mcp, then reload.",
	denied:
		"This page is not allowed to read HoBo Monitor. Allow it when Claude asks, or in the page's access settings.",
	stale: "HoBo Monitor stopped answering. Showing its last answer.",
} as const;

function noticeOf(
	statuses: readonly SourceUpdate["status"][],
): string | undefined {
	for (const state of ["invalid", "denied", "stale"] as const)
		if (statuses.some((status) => status.state === state))
			return NOTICES[state];
	return undefined;
}

export function Setup({
	reason,
	onRetry,
}: Readonly<{ reason: "no-mcp" | "offline"; onRetry?: () => void }>) {
	return (
		<section data-slot="setup" aria-labelledby="setup-title">
			<h2 id="setup-title">Connect HoBo</h2>
			{reason === "no-mcp" ? (
				<p>
					This page reads HoBo running on your computer, which only the Claude
					desktop app can reach. Open it there.
				</p>
			) : (
				<>
					<p>
						This page reads one project through the <code>hobo-monitor</code>{" "}
						server on your computer. It only reads, and needs no credentials.
					</p>
					<ol>
						<li>
							In the Claude desktop app, open Settings, then Developer, then
							Edit Config, and add:
							<pre>{SERVER_CONFIG}</pre>
						</li>
						<li>Restart Claude.</li>
					</ol>
					{onRetry ? (
						<button type="button" onClick={onRetry}>
							Check again
						</button>
					) : null}
				</>
			)}
		</section>
	);
}

export function HoboApp({
	mcp,
	servedTools,
	program = DEFAULT_DASHBOARD,
	server = MONITOR_SERVER,
	desktop = null,
	trayIcon,
	caller = null,
	onOffline,
}: Readonly<{
	mcp: ObservationWatcher;
	servedTools: Iterable<string>;
	program?: string;
	server?: string;
	desktop?: DesktopBridge | null;
	trayIcon?: string;
	caller?: ActionCaller | null;
	onOffline?: (offline: boolean) => void;
}>) {
	const [updates, setUpdates] = useState<Updates>(new Map());
	const [pending, setPending] = useState<ParsedAction | null>(null);
	const [attempt, setAttempt] = useState(0);
	const tools = useMemo(() => [...servedTools], [servedTools]);
	const composition = useMemo(
		() =>
			composeDashboard(
				createWidgetLibrary(() => new Map()),
				program,
				tools,
			),
		[program, tools],
	);
	useEffect(() => {
		if (!composition.ok) return;
		const stops = composition.dashboard.widgets.map((widget) =>
			watchObservation(
				mcp,
				widget,
				(update) =>
					setUpdates((previous) =>
						new Map(previous).set(widget.id, {
							...update,
							page:
								update.status.state === "stale"
									? previous.get(widget.id)?.page
									: update.page,
							receivedAtMs: Date.now(),
						}),
					),
				server,
			),
		);
		return () => {
			for (const stop of stops) stop();
		};
	}, [composition, mcp, server, attempt]);
	const views = useMemo(() => {
		const map = new Map<string, ParsedWidgetView>();
		for (const [id, update] of updates)
			if (update.page)
				map.set(
					id,
					observationView(
						update.page,
						update.status.storedAtMs ?? update.receivedAtMs,
					),
				);
		return map;
	}, [updates]);
	const library = useMemo(
		() => createWidgetLibrary(() => views, caller ? setPending : undefined),
		[views, caller],
	);
	const statuses = [...updates.values()].map((update) => update.status);
	const offline =
		statuses.length > 0 &&
		statuses.every((status) => status.state === "unavailable");
	useEffect(() => onOffline?.(offline), [offline, onOffline]);
	if (!composition.ok)
		return (
			<section data-slot="problems">
				<h2>This dashboard cannot be shown</h2>
				<ul>
					{composition.problems.map((problem) => (
						<li key={problem}>{problem}</li>
					))}
				</ul>
			</section>
		);
	if (offline)
		return (
			<Setup
				reason="offline"
				onRetry={() => {
					setUpdates(new Map());
					setAttempt((count) => count + 1);
				}}
			/>
		);
	const notice = noticeOf(statuses);
	return (
		<main data-slot="app">
			{notice ? (
				<p data-slot="notice" role="status">
					{notice}
				</p>
			) : null}
			<Renderer library={library} response={program} />
			{pending && caller ? (
				<ActionConfirm
					key={pending.id}
					action={pending}
					caller={caller}
					server={server}
					onClose={() => setPending(null)}
				/>
			) : null}
			{desktop ? (
				<DesktopAlerts
					desktop={desktop}
					widgets={composition.dashboard.widgets}
					views={views}
					{...(trayIcon === undefined ? {} : { trayIcon })}
				/>
			) : null}
		</main>
	);
}
