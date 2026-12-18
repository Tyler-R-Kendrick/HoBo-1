import { createWidgetLibrary } from "@hobo/ui-widgets";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ActionCaller } from "./actions.js";
import { HoboApp, Setup } from "./app.js";
import type { Sampler } from "./compose-request.js";
import { Composer } from "./composer.js";
import type { ObservationWatcher } from "./connector.js";
import { DEFAULT_TITLE, defaultDashboard } from "./default-dashboard.js";
import type { AppInstaller, DesktopBridge } from "./desktop.js";
import { InstallOffer } from "./install-offer.js";
import {
	listPins,
	type PinnedDashboardRecord,
	type PinStore,
	pinDashboard,
	removePin,
	savePin,
} from "./pins.js";

export type PinAccess = Readonly<{ db: PinStore; userId: string }>;

type Shown = Readonly<{
	program: string;
	request: string;
	pinned: boolean;
}>;

const TITLE = /Dashboard\(\s*"([^"]{1,80})"/;

export function dashboardTitle(program: string): string {
	return TITLE.exec(program)?.[1] ?? "Dashboard";
}

export function Workspace({
	mcp,
	servedTools,
	sample = null,
	pins = null,
	desktop = null,
	installer = null,
	trayIcon,
	caller = null,
	onRetry,
	now = Date.now,
}: Readonly<{
	mcp: ObservationWatcher;
	servedTools: readonly string[];
	sample?: Sampler | null;
	pins?: PinAccess | null;
	desktop?: DesktopBridge | null;
	installer?: AppInstaller | null;
	trayIcon?: string;
	caller?: ActionCaller | null;
	onRetry?: () => void;
	now?: () => number;
}>) {
	const overview = useMemo(() => defaultDashboard(servedTools), [servedTools]);
	const [shown, setShown] = useState<Shown | null>(null);
	const [composing, setComposing] = useState(false);
	const [offline, setOffline] = useState(false);
	const [saved, setSaved] = useState<readonly PinnedDashboardRecord[]>([]);
	const [pinNote, setPinNote] = useState("");
	const library = useMemo(() => createWidgetLibrary(() => new Map()), []);
	const reload = useCallback(async () => {
		if (!pins) return;
		setSaved(await listPins(pins.db, pins.userId));
	}, [pins]);
	useEffect(() => {
		reload().catch(() => setPinNote("Pinned dashboards could not be read."));
	}, [reload]);
	const current =
		shown ??
		(overview === undefined
			? null
			: { program: overview, request: "", pinned: true });
	const pin = () => {
		if (!pins || !current) return;
		const record = pinDashboard(
			dashboardTitle(current.program),
			current.request,
			current.program,
			now(),
		);
		savePin(pins.db, pins.userId, record)
			.then(() => {
				setShown({ ...current, pinned: true });
				setPinNote("");
				return reload();
			})
			.catch(() => setPinNote("This dashboard could not be pinned."));
	};
	const unpin = (id: string) => {
		if (!pins) return;
		removePin(pins.db, pins.userId, id)
			.then(reload)
			.catch(() => setPinNote("That pin could not be removed."));
	};
	const tabbed = current !== null && (saved.length > 0 || !current.pinned);
	return (
		<div data-slot="workspace" data-tabbed={tabbed || undefined}>
			<header data-slot="app-bar">
				<h1>HoBo</h1>
				<div data-slot="app-bar-actions">
					{installer && !desktop ? (
						<InstallOffer installer={installer} />
					) : null}
					{sample && current && !offline ? (
						<button
							type="button"
							aria-expanded={composing}
							aria-controls="composer"
							onClick={() => setComposing(!composing)}
						>
							New dashboard
						</button>
					) : null}
				</div>
			</header>
			{sample && current && composing && !offline ? (
				<Composer
					sample={sample}
					library={library}
					servedTools={servedTools}
					onComposed={(request, program) => {
						setComposing(false);
						setShown({ program, request, pinned: false });
					}}
				/>
			) : null}
			{tabbed && current ? (
				<nav data-slot="dashboards" aria-label="Dashboards">
					{overview === undefined ? null : (
						<button
							type="button"
							aria-pressed={current.program === overview}
							onClick={() => setShown(null)}
						>
							{DEFAULT_TITLE}
						</button>
					)}
					{saved.map((record) => (
						<span data-slot="pin" key={record.id}>
							<button
								type="button"
								aria-pressed={current.program === record.program}
								title={record.request}
								onClick={() =>
									setShown({
										program: record.program,
										request: record.request,
										pinned: true,
									})
								}
							>
								{record.title}
							</button>
							<button
								type="button"
								data-slot="unpin"
								aria-label={`Unpin ${record.title}`}
								onClick={() => unpin(record.id)}
							>
								<svg viewBox="0 0 16 16" aria-hidden="true">
									<path
										d="M4 4l8 8M12 4l-8 8"
										stroke="currentColor"
										strokeWidth="2.5"
										strokeLinecap="round"
									/>
								</svg>
							</button>
						</span>
					))}
					{current.pinned ? null : (
						<>
							<button type="button" aria-pressed="true">
								{dashboardTitle(current.program)}
							</button>
							{pins ? (
								<button type="button" data-slot="pin-current" onClick={pin}>
									Pin
								</button>
							) : null}
						</>
					)}
				</nav>
			) : null}
			{pinNote ? (
				<p data-slot="notice" role="status">
					{pinNote}
				</p>
			) : null}
			{current ? (
				<HoboApp
					key={current.program}
					mcp={mcp}
					servedTools={servedTools}
					program={current.program}
					desktop={desktop}
					caller={caller}
					onOffline={setOffline}
					{...(trayIcon === undefined ? {} : { trayIcon })}
				/>
			) : (
				<Setup reason="offline" {...(onRetry ? { onRetry } : {})} />
			)}
		</div>
	);
}
