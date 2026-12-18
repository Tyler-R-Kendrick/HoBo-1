import type { ParsedWidgetView } from "@hobo/ui-widgets";

export type DesktopPermission = "notifications" | "menu-bar";

export type DesktopPermissionState =
	| "granted"
	| "prompt"
	| "denied"
	| "unavailable";

export type TrayItem = Readonly<{
	title: string;
	toolTip: string;
	icon?: string;
	click?: () => void;
}>;

export type DesktopBridge = Readonly<{
	permissions: Readonly<{
		state(name: DesktopPermission): Promise<DesktopPermissionState>;
		request(
			names: readonly DesktopPermission[],
		): Promise<Readonly<Record<string, DesktopPermissionState>>>;
	}>;
	tray: Readonly<{ set(item: TrayItem): Promise<boolean> }>;
	notification: Readonly<{ show(options: { body: string }): Promise<void> }>;
	window: Readonly<{ show(): Promise<void> }>;
}>;

export type InstallState = "available" | "installed" | "unavailable";

export type InstallAnswer =
	| "installed"
	| "opened"
	| "cancelled"
	| "unavailable"
	| "failed";

export type AppInstaller = Readonly<{
	state(): Promise<InstallState>;
	request(): Promise<InstallAnswer>;
	open?(): Promise<InstallAnswer>;
}>;

export type WatchedWidget = Readonly<{
	id: string;
	source: string;
	title: string;
}>;

export const ALERT_SOURCES = new Set([
	"monitoring-releases",
	"monitoring-incidents",
]);

export const DEPLOY_SOURCES = new Set([
	"monitoring-health",
	"monitoring-releases",
]);

export type TrayHealth = Readonly<{ title: string; toolTip: string }>;

export type AlertScan = Readonly<{
	alerts: readonly string[];
	seen: ReadonlyMap<string, ReadonlySet<string>>;
}>;

const TRAY_TITLES = {
	ok: "HoBo ok",
	warn: "HoBo warn",
	error: "HoBo down",
	neutral: "HoBo",
} as const;

const RANK = { neutral: 0, ok: 1, warn: 2, error: 3 } as const;

type Tone = keyof typeof RANK;

export function deployHealth(
	widgets: readonly WatchedWidget[],
	views: ReadonlyMap<string, ParsedWidgetView>,
): TrayHealth {
	const watched = widgets.flatMap((widget) => {
		const view = views.get(widget.id);
		return DEPLOY_SOURCES.has(widget.source) && view ? [{ widget, view }] : [];
	});
	const tone = watched.reduce<Tone>((worst, { view }) => {
		const next = view.tone ?? "neutral";
		return RANK[next] > RANK[worst] ? next : worst;
	}, "neutral");
	const toolTip =
		watched.length === 0
			? "Waiting for deploy health"
			: watched
					.map(({ widget, view }) => `${widget.title}: ${view.headline}`)
					.join(" · ");
	return { title: TRAY_TITLES[tone], toolTip: toolTip.slice(0, 100) };
}

export function collectAlerts(
	seen: ReadonlyMap<string, ReadonlySet<string>>,
	widgets: readonly WatchedWidget[],
	views: ReadonlyMap<string, ParsedWidgetView>,
): AlertScan {
	const next = new Map(seen);
	const alerts: string[] = [];
	for (const widget of widgets) {
		const view = views.get(widget.id);
		if (!ALERT_SOURCES.has(widget.source) || !view) continue;
		const failing = new Set(
			(view.items ?? [])
				.filter((item) => item.tone === "error")
				.map((item) => `${item.label} ${item.detail ?? ""}`.trim()),
		);
		const before = seen.get(widget.id);
		if (before)
			for (const key of failing)
				if (!before.has(key))
					alerts.push(`${widget.title}: ${key}`.slice(0, 300));
		next.set(widget.id, failing);
	}
	return { alerts, seen: next };
}
