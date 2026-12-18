import { GithubPanel } from "./github-panel";
import type { GithubView } from "../scripts/github-journey.mts";
import { Button } from "@ui-sdk/react/button";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import mark from "../../../../apps/site/public/favicon.svg";
import bo from "../../../../apps/site/src/assets/bo-idle-cutout.webp";
import type { View } from "../scripts/recover.mts";
import { Collection } from "./collection";
import {
	type Channel,
	type Connection,
	type FieldInfo,
	forget,
	pair,
	post,
	resume,
	surface,
} from "./transport";
import "../../../../packages/internal/ui/connect/src/client/styles.css";
import "./view.css";

type State = View & {
	fields: FieldInfo[];
	github: GithubView;
	channel?: Channel;
};
const local = surface !== "external";
const pairing = [
	{
		name: "code",
		title: "Pairing code",
		hint: "Shown only in the private preview. This connects the tab to the encrypted form.",
	},
];
const label: Record<string, string> = {
	HOBO_CI_RELAY_PROJECTION_REQUIRED:
		"The store is connected. The trusted Bitwarden reader must verify this deployment before release.",
	HOBO_CI_DEPLOY_AUTH_REQUIRED:
		"The connected store has no working Vercel deployment credential.",
	HOBO_OWNER_PERSISTENCE_UNAVAILABLE:
		"The saved store connection is unavailable. Private settings stay locked.",
	HOBO_OWNER_REUSE_UNAVAILABLE:
		"No saved store connection is available for this project.",
	HOBO_OWNER_PROVIDER_REJECTED: "The store refused the existing connection.",
	HOBO_OWNER_PROVIDER_UNAVAILABLE:
		"The secret store is temporarily unreachable.",
	HOBO_CI_RELAY_WRITER_UNAVAILABLE:
		"The store has no verified writer for these settings.",
	HOBO_CI_RELAY_PROVIDER_UNSUPPORTED:
		"This provider needs its trusted owner host to deliver the relay.",
	HOBO_OWNER_CONSENT_DECLINED:
		"Recovery was paused. Choose Retry recovery to continue.",
	HOBO_CI_GITHUB_APP_SETUP_REQUIRED:
		"Check GitHub repository access before applying these settings.",
	HOBO_CI_ACCOUNT_BINDING_REQUIRED:
		"The relay couldn’t confirm which account owns this deployment. The saved account will be checked again.",
	HOBO_CI_SECRET_STORE_NOT_CONNECTED:
		"The saved store has no runtime binding for this relay.",
	HOBO_OWNER_CHECKOUT_CHANGED:
		"The release checkout changed. Deployment is on hold.",
};
function status(data: State) {
	switch (data.phase) {
		case "ready":
			return "Production reports ready at the requested revision.";
		case "checking":
			return "Checking production and the existing store connection…";
		case "unavailable":
			return "Production could not be verified. Retrying automatically.";
		case "review":
			return "Review the release before it goes to preview.";
		case "repairing":
			return "Checking the missing settings against the connected store.";
		case "deploying":
			return "Deploying to preview first. Production follows only after verification.";
		case "verifying":
			return "Waiting for production to report the expected revision.";
		case "reconcile":
			return "A previous write is unconfirmed. Checking the release without repeating the write.";
		default:
			return (
				(label[data.code] ?? "The store check did not pass.") +
				(data.code === "HOBO_OWNER_CONSENT_DECLINED"
					? ""
					: " Checking again automatically.")
			);
	}
}
function Copy({ code }: { code: string }) {
	const [message, say] = useState("Copy code");
	const input = useRef<HTMLInputElement>(null);
	function select() {
		input.current?.focus();
		input.current?.select();
	}
	async function copy() {
		select();
		try {
			if (document.execCommand("copy")) {
				say("Copied");
				return;
			}
		} catch {}
		try {
			await navigator.clipboard.writeText(code);
			say("Copied");
		} catch {
			select();
			say("Use Ctrl+C or ⌘C");
		}
	}
	return (
		<div className="copy">
			<label>
				Pairing code
				<input
					ref={input}
					readOnly
					value={code}
					onFocus={select}
					onCopy={(e) => {
						if (e.clipboardData) {
							e.clipboardData.setData("text/plain", code);
							e.preventDefault();
						}
					}}
				/>
			</label>
			<Button onClick={copy}>{message}</Button>
		</div>
	);
}
function Experience() {
	const [state, set] = useState<State>();
	const [offline, lost] = useState(false);
	const [retrying, requestRetry] = useState(false);
	const [busy, disable] = useState(false);

	const [connection, connect] = useState<Connection>();
	const [disconnected, rejoin] = useState(0);
	const [notice, notify] = useState("");
	const sequence = useRef(0),
		lock = useRef(false);
	async function refresh(retry = false) {
		const attempt = ++sequence.current;
		try {
			const next = await post<State>(retry ? "/check" : "/state");
			if (attempt !== sequence.current) return;
			set(next);
			lost(false);
			if (!next.channel) {
				connect(undefined);
				forget();
			}
		} catch (error) {
			if (attempt !== sequence.current) return;
			lost(true);
			if (error instanceof Error && error.message === "409" && local) {
				try {
					const response = await fetch("/", {
						cache: "no-store",
						redirect: "error",
					});
					if (response.ok) location.reload();
				} catch {}
			}
		}
	}
	useEffect(() => {
		let done = false,
			timer: number;
		async function poll() {
			await refresh();
			if (!done) timer = window.setTimeout(poll, 2000);
		}
		void poll();
		const online = () => void refresh(true);
		window.addEventListener("online", online);
		return () => {
			done = true;
			clearTimeout(timer);
			window.removeEventListener("online", online);
		};
	}, []);
	const channel = state?.channel;
	const linked =
		channel && channel.fingerprint === connection?.fingerprint
			? connection
			: undefined;
	async function run(action: () => Promise<void>) {
		if (lock.current) return;
		lock.current = true;
		disable(true);
		notify("");
		try {
			await action();
		} catch (error) {
			notify(
				error instanceof Error && error.message === "410"
					? "This connection is no longer valid. Check the latest form."
					: "Connection interrupted. Checking the last operation before continuing.",
			);
		} finally {
			lock.current = false;
			disable(false);
			await refresh();
		}
	}
	function join(challenge: { code: string } | { resume: string }) {
		if (channel && state)
			void run(async () =>
				connect(await pair(channel, state.revision, challenge)),
			);
	}
	useEffect(() => {
		if (!channel || linked || offline) return;
		const ticket = resume(channel);
		if (ticket) {
			const timer = window.setTimeout(
				() => join({ resume: ticket }),
				disconnected ? 1000 : 0,
			);
			return () => clearTimeout(timer);
		}
	}, [channel?.fingerprint, channel?.paired, offline, disconnected]);
	useEffect(() => {
		if (!channel) return;
		const id = window.setTimeout(
			() => {
				connect(undefined);
				forget();
				void refresh();
			},
			Math.max(0, channel.deadline - Date.now()),
		);
		return () => clearTimeout(id);
	}, [channel?.deadline]);
	function send(content: Record<string, string | boolean> | null) {
		if (!linked) return;
		void run(async () => {
			try {
				await linked.answer(content);
				forget();
				notify(
					content
						? "Response received. Checking the result…"
						: "Request cancelled.",
				);
			} catch (error) {
				rejoin((n) => n + 1);
				throw error;
			} finally {
				connect(undefined);
			}
		});
	}
	const privatePrompt = linked?.prompt.params;
	const live = state?.remote;
	const gaps = live ? live.missing.length + live.invalid.length : null;
	const title =
		state?.phase === "ready"
			? "Relay is ready"
			: privatePrompt?.review
				? "Review release"
				: channel
					? "Finish setup"
					: "Set up your CI relay";
	return (
		<>
			<header>
				<div>
					<img width="30" height="40" src={mark} alt="" />
					CI relay
				</div>
				{local ? (
					<a href="/open" rel="noopener noreferrer" target="_blank">
						Open in browser{" "}
						<svg
							aria-hidden="true"
							width="14"
							height="14"
							viewBox="0 0 16 16"
							fill="none"
							stroke="currentColor"
							strokeWidth="1.8"
						>
							<path d="M2 14 14 2M3 2h11v11" />
						</svg>
					</a>
				) : (
					<span>Private setup</span>
				)}
			</header>
			<section className="hobo-card">
				<div className="intro">
					<div>
						<small>VERCEL · PRODUCTION</small>
						<h1>{title}</h1>
						<p className="hostname">hobo-ci.vercel.app</p>
					</div>
					<img src={bo} width="84" height="88" alt="" />
				</div>
				<div className="status" role="status">
					<strong>
						{offline
							? "Reconnecting to the preview"
							: gaps === null
								? "Checking production…"
								: gaps === 0
									? "No reported gaps"
									: gaps === 1
										? "1 setting needs attention"
										: gaps + " settings need attention"}
					</strong>
					<p>
						{offline
							? "Keep this tab open. I’ll retry when the connection returns."
							: state
								? status(state)
								: "Looking for a saved connection…"}
					</p>
					{state && (
						<div className="retry">
							<span>
								{live
									? "Checked " + new Date(live.verifiedAt).toLocaleTimeString()
									: "Waiting for a response"}
							</span>
							<Button
								data-recovery=""
								data-variant="secondary"
								disabled={
									retrying ||
									busy ||
									!!channel ||
									["checking", "deploying", "repairing", "review"].includes(
										state.phase,
									)
								}
								onClick={() => {
									requestRetry(true);
									void refresh(true).finally(() =>
										window.setTimeout(() => requestRetry(false), 1200),
									);
								}}
							>
								{retrying ? "Rechecking…" : "Retry recovery"}
							</Button>
						</div>
					)}
				</div>
				{notice && <p role="alert">{notice}</p>}
				{channel ? (
					<>
						{privatePrompt ? (
							<>
								<h2>
									{privatePrompt.review
										? "Preview, then production"
										: "Complete the missing settings"}
								</h2>
								<p>
									{privatePrompt.review
										? "Release " +
											state?.revision +
											" to production only if the same build passes preview."
										: "Only the missing entries will be encrypted and sent to the connected store."}
								</p>
								<Collection
									key={linked.prompt.id}
									items={privatePrompt.fields}
									busy={busy || offline}
									label={
										privatePrompt.review ? "Approve release" : "Save securely"
									}
									send={(values) =>
										send(privatePrompt.review ? { approved: true } : values)
									}
									cancel={() => send(null)}
								/>
							</>
						) : channel.paired ? (
							<p>The encrypted form is open in the connected tab.</p>
						) : local && channel.code ? (
							<>
								<h2>Private form ready</h2>
								<p>Continue here, or enter this code in the external tab.</p>
								<Copy code={channel.code} />
								<Button
									data-variant="primary"
									disabled={busy}
									onClick={() => join({ code: channel.code ?? "" })}
								>
									Continue here
								</Button>
							</>
						) : (
							<Collection
								items={pairing}
								label="Connect tab"
								busy={busy}
								send={(values) => join({ code: values.code ?? "" })}
							/>
						)}
					</>
				) : state?.github ? (
					<GithubPanel
						value={state.github}
						internal={local}
						offline={offline}
						changed={() => refresh()}
					/>
				) : null}
				{!!state?.fields.length && (
					<details>
						<summary>Other relay settings ({state.fields.length})</summary>
						<ul>
							{state.fields.map((item) => (
								<li key={item.name}>
									<strong>{item.title}</strong>
									<span>
										{item.name === "HOBO_CI_PUBLIC_URL"
											? "Detected from the deployment target. Awaiting write access."
											: item.hint}
									</span>
								</li>
							))}
						</ul>
					</details>
				)}
				{live && (
					<footer>
						Production · {live.commit.slice(0, 10)}
						<br />
						Requested · {state?.revision.slice(0, 10)}
						{live.writer === false && <div>Remote setup is read-only.</div>}
					</footer>
				)}
			</section>
		</>
	);
}
const root = document.getElementById("root");
if (root) createRoot(root).render(<Experience />);
