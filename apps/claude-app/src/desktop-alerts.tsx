import type { ParsedWidgetView } from "@hobo/ui-widgets";
import { useEffect, useRef, useState } from "react";
import {
	collectAlerts,
	type DesktopBridge,
	type DesktopPermission,
	deployHealth,
	type WatchedWidget,
} from "./desktop.js";

const NEEDED = [
	"notifications",
	"menu-bar",
] as const satisfies readonly DesktopPermission[];

const MAX_ALERTS_AT_ONCE = 3;

type Access = "checking" | "granted" | "ask" | "denied";

export function DesktopAlerts({
	desktop,
	widgets,
	views,
	trayIcon,
}: Readonly<{
	desktop: DesktopBridge;
	widgets: readonly WatchedWidget[];
	views: ReadonlyMap<string, ParsedWidgetView>;
	trayIcon?: string;
}>) {
	const [access, setAccess] = useState<Access>("checking");
	const seen = useRef<ReadonlyMap<string, ReadonlySet<string>>>(new Map());
	useEffect(() => {
		let live = true;
		void Promise.all(NEEDED.map((name) => desktop.permissions.state(name)))
			.then((states) => {
				if (!live) return;
				if (states.every((state) => state === "granted")) setAccess("granted");
				else if (states.some((state) => state === "prompt")) setAccess("ask");
				else setAccess("denied");
			})
			.catch(() => live && setAccess("denied"));
		return () => {
			live = false;
		};
	}, [desktop]);
	useEffect(() => {
		if (access !== "granted") return;
		const health = deployHealth(widgets, views);
		const item = {
			...health,
			click: () => void desktop.window.show().catch(() => {}),
		};
		void desktop.tray
			.set(trayIcon === undefined ? item : { ...item, icon: trayIcon })
			.catch(() => {});
		const next = collectAlerts(seen.current, widgets, views);
		seen.current = next.seen;
		for (const body of next.alerts.slice(0, MAX_ALERTS_AT_ONCE))
			void desktop.notification.show({ body }).catch(() => {});
	}, [access, desktop, widgets, views, trayIcon]);
	if (access === "ask")
		return (
			<p data-slot="desktop-access">
				<button
					type="button"
					onClick={() =>
						void desktop.permissions
							.request(NEEDED)
							.then((states) =>
								setAccess(
									NEEDED.every((name) => states[name] === "granted")
										? "granted"
										: "denied",
								),
							)
							.catch(() => setAccess("denied"))
					}
				>
					Show deploy health in the menu bar and alert me
				</button>
			</p>
		);
	if (access === "denied")
		return (
			<p data-slot="desktop-access">
				Menu bar health and alerts are off for this app.
			</p>
		);
	return null;
}
