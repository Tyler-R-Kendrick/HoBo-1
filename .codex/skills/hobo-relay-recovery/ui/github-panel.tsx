import {
	JSONUIProvider,
	Renderer,
	type ComponentRegistry,
} from "@json-render/react";
import { Button } from "@ui-sdk/react/button";
import {
	createContext,
	useContext,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type {
	GithubView,
	GithubStep,
	Handoff,
} from "../scripts/github-journey.mts";
import { TargetEditor } from "./github-target";
import { post } from "./transport";

type Item =
	| { label: string; href: string }
	| { label: string; step: GithubStep | "edit"; candidate?: string };
type Panel = {
	value: GithubView;
	internal: boolean;
	offline: boolean;
	changed: () => Promise<void>;
};
const copy: Record<GithubView["phase"], [string, string]> = {
	checking: [
		"Checking GitHub…",
		"Looking for the App already connected to this repository.",
	],
	locked: [
		"Installation unconfirmed",
		"We need the saved App connection to check repository access. We’ll keep checking without starting a sign-in.",
	],
	empty: [
		"Is there already an App?",
		"No App was found in the connected store. Review GitHub before creating anything.",
	],
	partial: [
		"Existing setup found",
		"Some connection records are missing. Restore the original connection in the selected store. Creating another App is blocked.",
	],
	review: [
		"Confirm a new App",
		"Only continue if you checked the account’s owned and installed Apps. GitHub will show the requested permissions before creation.",
	],
	unknown: [
		"Installation unconfirmed",
		"GitHub did not confirm access to this repository. Check the existing installation and its repository selection.",
	],
	installed: [
		"App installed",
		"GitHub confirmed repository access. We’ll check your existing account link as soon as the relay is ready.",
	],
	missing: [
		"Install the existing App",
		"The verified App isn’t installed for this account. Choose this repository on GitHub, then return here.",
	],
	limited: [
		"Allow repository access",
		"The App is already installed. Include this repository in the installation’s repository selection.",
	],
	suspended: [
		"Installation suspended",
		"Review the existing installation on GitHub to restore access.",
	],
	linked: [
		"Connected",
		"The installed App and relay account already have access. No further GitHub steps are needed.",
	],
	pending: [
		"Waiting for GitHub",
		"Return here after completing the step on GitHub. Checks continue automatically.",
	],
	failed: [
		"Couldn’t verify the connection",
		"We couldn’t confirm the saved connection or repository access. Your installation is unchanged.",
	],
	uncertain: [
		"Check GitHub before proceeding",
		"An earlier request could have completed. Automatic creation is blocked until the original App is verified.",
	],
};
function actions(view: GithubView, internal: boolean): Item[] {
	if (view.phase === "linked" || view.phase === "checking") return [];
	const check: Item = { label: "Check installation", step: "check" };
	const settings: Item[] = view.settings
		? [
				{
					label:
						view.action === "manage"
							? "Manage repository access"
							: "View installed Apps",
					href: view.settings,
				},
			]
		: [];
	const open: Item = { label: "Continue in browser", href: "/open" };
	if (view.action === "install" || view.action === "authorize") {
		return [
			internal
				? open
				: view.action === "install"
					? { label: "Install GitHub App", step: "install" }
					: { label: "Link existing installation", step: "authorize" },
			check,
		];
	}
	if (view.action === "manage" || view.issue === "INVENTORY")
		return [...settings, check];
	if (view.phase === "review")
		return internal
			? [open]
			: [
					{ label: "No existing App · Create on GitHub", step: "create" },
					{ label: "Cancel", step: "cancel" },
				];
	if (view.phase === "empty")
		return [
			...settings,
			internal ? open : { label: "I need a new App", step: "review" },
			check,
		];
	if (view.phase === "pending") return [check];
	return [check, ...settings];
}
const Controls = createContext<{
	items: Item[];
	busy: boolean;
	press: (action: GithubStep | "edit", candidate?: string) => void;
} | null>(null);
const registry: ComponentRegistry = {
	Actions({ children }) {
		return <div className="hobo-actions">{children}</div>;
	},
	Action({ element }) {
		const current = useContext(Controls);
		const index = Number(element.props.index);
		const item = current?.items[index];
		if (!item || !current) return null;
		if ("href" in item)
			return (
				<a
					className="provider-link"
					href={item.href}
					rel="noopener noreferrer"
					target="_blank"
				>
					{item.label}
				</a>
			);
		return (
			<Button
				type="button"
				data-editor={item.step === "edit" ? (item.candidate ?? "") : undefined}
				data-variant={index === 0 ? "primary" : "secondary"}
				disabled={current.busy}
				onClick={() => current.press(item.step, item.candidate)}
			>
				{current.busy && index === 0 ? "Checking…" : item.label}
			</Button>
		);
	},
};
export function handoff(data: Handoff) {
	const url = new URL(data.url);
	if (url.username || url.password || url.hash)
		throw new Error("Invalid handoff");
	if (data.kind === "navigate") {
		const install =
			url.origin === "https://github.com" &&
			/^\/apps\/[A-Za-z0-9-]+\/installations\/new$/.test(url.pathname);
		const authorize =
			url.origin === "https://hobo-ci.vercel.app" &&
			url.pathname === "/ci/app-registration/existing";
		if (!install && !authorize) throw new Error("Invalid handoff");
		location.assign(url.href);
		return;
	}
	if (
		url.origin !== "https://github.com" ||
		!/^\/(organizations\/[A-Za-z0-9-]+\/)?settings\/apps\/new$/.test(
			url.pathname,
		) ||
		typeof data.manifest !== "string"
	)
		throw new Error("Invalid manifest");
	const form = document.createElement("form");
	form.method = "post";
	form.action = url.href;
	const manifest = document.createElement("input");
	manifest.type = "hidden";
	manifest.name = "manifest";
	manifest.value = data.manifest;
	form.append(manifest);
	document.body.append(form);
	form.submit();
	form.remove();
}
export function GithubPanel(props: Panel) {
	const panel = useRef<HTMLElement>(null);
	const pending = useRef<string | undefined>(undefined);
	const { selection } = props.value;
	useLayoutEffect(() => {
		if (pending.current && pending.current !== selection) {
			pending.current = undefined;
			panel.current?.querySelector<HTMLElement>("h2")?.focus();
		}
	}, [selection]);
	return (
		<section ref={panel} className="github" aria-label="GitHub App">
			<GithubControls
				key={selection}
				{...props}
				saved={() => {
					pending.current = selection;
				}}
			/>
		</section>
	);
}
function GithubControls({
	value,
	internal,
	offline,
	changed,
	saved,
}: Panel & { saved: () => void }) {
	const [busy, set] = useState(false),
		lock = useRef(false);
	const [notice, say] = useState("");
	const [editing, edit] = useState<string>();
	const section = useRef<HTMLDivElement>(null);
	const opener = useRef<string | undefined>(undefined);
	useLayoutEffect(() => {
		const container = section.current?.parentElement;
		if (editing !== undefined) {
			container?.querySelector<HTMLInputElement>("form input")?.focus();
		} else if (opener.current !== undefined) {
			const button = Array.from(
				container?.querySelectorAll<HTMLButtonElement>("[data-editor]") ?? [],
			).find((el) => el.dataset.editor === opener.current);
			if (button && !button.disabled) button.focus();
			else container?.querySelector<HTMLElement>("h2")?.focus();
			opener.current = undefined;
		}
	}, [editing]);
	const items = actions(value, internal);
	if (internal && !value.pending && value.phase !== "uncertain") {
		for (const candidate of value.candidates ?? [])
			items.push({ label: "Choose " + candidate, step: "edit", candidate });
		items.push({ label: "Change repository", step: "edit" });
	}
	const [title, summary] =
		copy[
			value.phase === "linked" && value.issue === "BINDING"
				? "installed"
				: value.phase
		];
	const message = value.previous
		? "GitHub confirms earlier activity by " +
			value.previous.slug +
			". Current repository access still needs verification. New App creation is off."
		: value.issue === "INVENTORY"
			? "GitHub shows " +
				value.observed +
				" on this repository. Deployment still requires the matching saved connection."
			: value.issue === "OWNER"
				? "GitHub couldn’t verify this account and account type. Check the repository selection."
				: value.action === "authorize"
					? "The App is installed. Continue to link it to the relay. Existing authorization will be reused."
					: value.issue === "BINDING"
						? "GitHub confirmed access, but the saved relay account does not confirm this installation. Deployment waits for a matching account."
						: value.issue === "REPORTED"
							? "We’ll check the App you reported when the saved connection is available. New App creation is off."
							: value.issue === "TARGET"
								? "The checkout has no verified GitHub repository."
								: value.issue === "RUNTIME"
									? "The owner store is connected. The runtime binding still needs verification before setup."
									: summary;
	async function press(step: GithubStep | "edit", candidate?: string) {
		if (lock.current) return;
		if (step === "edit") {
			opener.current = candidate ?? "";
			return edit(candidate ?? value.slug ?? value.previous?.slug ?? "");
		}
		lock.current = true;
		set(true);
		say("");
		try {
			const data = await post<Handoff | { github: GithubView }>("/github", {
				step,
				selection: value.selection,
			});
			if ("kind" in data) handoff(data);
			else if (step === "check" && data.github.phase === value.phase)
				say(
					data.github.checkedAt === value.checkedAt
						? "An installation check is already running or just finished."
						: data.github.phase === "locked"
							? "The saved connection is still unavailable. No changes were made."
							: "Checked again. No change to the installation.",
				);
		} catch {
			say(
				"Couldn’t confirm the result. Checking the existing connection before proceeding.",
			);
		} finally {
			try {
				await changed();
			} finally {
				lock.current = false;
				set(false);
			}
		}
	}
	const spec = {
		root: "actions",
		elements: {
			actions: {
				type: "Actions",
				props: {},
				children: items.map((_, i) => "action" + i),
			},
			...Object.fromEntries(
				items.map((_, index) => [
					"action" + index,
					{ type: "Action", props: { index }, children: [] },
				]),
			),
		},
	};
	return (
		<>
			<div ref={section} className="repository">
				<strong>GitHub App</strong>
				<span>{value.repo || "Choose a repository"}</span>
			</div>
			{value.slug && <p className="hobo-muted">Selected App · {value.slug}</p>}
			{internal && editing !== undefined ? (
				<TargetEditor
					value={value}
					app={editing}
					offline={offline}
					changed={changed}
					cancel={() => edit(undefined)}
					saved={saved}
				/>
			) : (
				<>
					<h2 tabIndex={-1} aria-live="polite">
						{title}
					</h2>
					<p className="hobo-muted">{message}</p>
					{value.previous && (
						<p>
							Registered by {value.previous.owner} ·{" "}
							<a
								href={
									"https://github.com/" +
									value.repo +
									"/pull/" +
									value.previous.number
								}
								target="_blank"
								rel="noreferrer"
							>
								View pull request #{value.previous.number}
							</a>
						</p>
					)}
					{value.candidates?.length ? (
						<p>
							Apps with access to {value.repo} include{" "}
							{value.candidates.join(", ")}. No App was selected automatically.
						</p>
					) : null}
					<Controls.Provider value={{ items, busy: offline || busy, press }}>
						<JSONUIProvider registry={registry}>
							<Renderer spec={spec} registry={registry} />
						</JSONUIProvider>
					</Controls.Provider>
					{notice && <p role="status">{notice}</p>}
				</>
			)}
		</>
	);
}
