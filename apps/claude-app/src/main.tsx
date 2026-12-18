import { createRoot } from "react-dom/client";
import type { ActionCaller } from "./actions.js";
import { Setup } from "./app.js";
import type { Sampler } from "./compose-request.js";
import { MONITOR_SERVER, type ObservationWatcher } from "./connector.js";
import type { AppInstaller, DesktopBridge } from "./desktop.js";
import type { PinStore } from "./pins.js";
import { type PinAccess, Workspace } from "./workspace.js";

type ListedServers = Readonly<{
	servers: readonly Readonly<{
		server: string;
		tools: readonly Readonly<{ name: string }>[];
	}>[];
}>;

type McpNamespace = ObservationWatcher &
	ActionCaller &
	Readonly<{ listTools(): Promise<ListedServers> }>;

type DesktopNamespace = Partial<DesktopBridge> &
	Readonly<{
		install?: AppInstaller;
		app?: Readonly<{
			dock: Readonly<{
				setIcon(png: string): Promise<Readonly<{ written: boolean }>>;
			}>;
		}>;
	}>;

type Capabilities = Readonly<{
	mcp: McpNamespace;
	sample: Sampler;
	db: PinStore;
	user: Readonly<{ id(): Promise<string | null> }>;
	desktop: DesktopNamespace;
}>;

declare global {
	interface Window {
		claude?: Readonly<{
			use<K extends keyof Capabilities>(
				name: K,
			): Promise<Capabilities[K] | null>;
		}>;
	}
}

function token(name: string): string {
	return getComputedStyle(document.documentElement)
		.getPropertyValue(name)
		.trim();
}

function drawMark(
	size: number,
	disc: string,
	letter?: string,
): string | undefined {
	const canvas = document.createElement("canvas");
	canvas.width = size;
	canvas.height = size;
	const context = canvas.getContext("2d");
	if (!context) return undefined;
	context.fillStyle = disc;
	context.beginPath();
	context.arc(size / 2, size / 2, size * 0.42, 0, Math.PI * 2);
	context.fill();
	if (letter) {
		context.fillStyle = letter;
		context.font = `700 ${Math.round(size * 0.5)}px system-ui, sans-serif`;
		context.textAlign = "center";
		context.textBaseline = "middle";
		context.fillText("H", size / 2, size / 2);
	}
	return canvas.toDataURL("image/png");
}

function bridgeOf(desktop: DesktopNamespace | null): DesktopBridge | null {
	const { permissions, tray, notification, window: appWindow } = desktop ?? {};
	return permissions && tray && notification && appWindow
		? { permissions, tray, notification, window: appWindow }
		: null;
}

async function pinAccess(): Promise<PinAccess | null> {
	const [db, user] = await Promise.all([
		window.claude?.use("db"),
		window.claude?.use("user"),
	]);
	const userId = (await user?.id()) ?? null;
	return db && userId ? { db, userId } : null;
}

async function servedBy(mcp: McpNamespace): Promise<readonly string[]> {
	const listed = await mcp
		.listTools()
		.catch((): ListedServers => ({ servers: [] }));
	return listed.servers
		.filter((entry) => entry.server === MONITOR_SERVER)
		.flatMap((entry) => entry.tools.map((tool) => tool.name));
}

const host = document.getElementById("root");
if (host) {
	const root = createRoot(host);
	const mcp = (await window.claude?.use("mcp")) ?? null;
	if (mcp === null) root.render(<Setup reason="no-mcp" />);
	else {
		const [sample, pins, desktop] = await Promise.all([
			window.claude?.use("sample") ?? null,
			pinAccess().catch(() => null),
			window.claude?.use("desktop") ?? null,
		]);
		const appIcon = drawMark(256, token("--ink"), token("--paper"));
		if (appIcon) void desktop?.app?.dock.setIcon(appIcon).catch(() => {});
		const trayIcon = drawMark(36, "black");
		const show = async () => {
			const servedTools = await servedBy(mcp);
			root.render(
				<Workspace
					key={servedTools.join(",")}
					mcp={mcp}
					caller={mcp}
					servedTools={servedTools}
					sample={sample ?? null}
					pins={pins}
					desktop={bridgeOf(desktop ?? null)}
					installer={desktop?.install ?? null}
					onRetry={() => void show()}
					{...(trayIcon === undefined ? {} : { trayIcon })}
				/>,
			);
		};
		await show();
	}
}
