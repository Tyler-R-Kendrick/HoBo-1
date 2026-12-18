import { parseAppDirectory } from "../../_generated/cue/data_models/parse.js";
import { parseJsonTree } from "../json-inspect.js";
import { href } from "../url.js";
import {
	handoffUrl,
	intents,
	resolveHandoff,
	reviewMetrics,
} from "./handoff.js";

export function connectReview() {
	const root = document.querySelector<HTMLElement>("[data-catalog]");
	if (!root?.dataset.catalog) return;
	const { apps } = parseAppDirectory(parseJsonTree(root.dataset.catalog));
	const get = (selector: string) => {
		const el = root.querySelector<HTMLElement>(selector);
		if (!el) throw new Error("Incomplete review form");
		return el;
	};
	const panel = get("[data-supported]");
	const unsupported = get("[data-unsupported]");
	const confirm = get("[data-confirm]");
	const cancel = get("[data-cancel]");
	const resume = get("[data-resume]");
	const open = get("[data-trial]");
	const details = get("[data-details]");
	const status = get('[role="status"]');
	const metrics = reviewMetrics();
	const report = () =>
		document.dispatchEvent(
			new CustomEvent("hobo:review-counts", { detail: metrics.counts() }),
		);
	let reviewed = "";
	function render(complete: boolean) {
		const url = new URL(location.href);
		if (url.hash === "#main") url.hash = "";
		const request = resolveHandoff(apps, url, Date.now());
		panel.hidden = !request;
		cancel.hidden = !request;
		unsupported.hidden = !!request;
		details.hidden = true;
		open.hidden = true;
		confirm.hidden = false;
		resume.hidden = true;
		if (!request) {
			history.replaceState(null, "", location.pathname);
			status.textContent = "No request was approved.";
			return;
		}
		const { app, mode, canTry, source: kind } = request;
		if (!url.searchParams.has("ref"))
			history.replaceState(history.state, "", handoffUrl(url, app, mode, kind));
		const key = [app.id, app.revision, mode, kind].join("|");
		get("[data-kind]").textContent =
			kind === "catalog" ? "Directory entry" : "Public GitHub repository";
		get("[data-title]").textContent = app.title;
		get("[data-owner]").textContent = app.repository.split("/")[0];
		const source = get("[data-source]");
		source.setAttribute(
			"href",
			`https://github.com/${app.repository}/tree/${app.revision}`,
		);
		source.textContent = app.repository;
		get("[data-revision]").textContent = app.revision;
		get("[data-mode]").textContent = intents[mode];
		get("[data-target]").textContent =
			app.mode === "self-host"
				? "Your own server"
				: mode === "deploy"
					? "No verified hosting target"
					: "This browser";
		get("[data-custody]").textContent = app.custody;
		get("[data-explanation]").textContent =
			mode === "deploy"
				? "Hosting requires separate verification and approval. No live deployment is available from this link."
				: mode === "compare"
					? app.prerequisite
					: canTry
						? "You can start this app locally after review."
						: "No current browser verification for this revision. Only instructions are available.";
		if (complete && reviewed === key) {
			metrics.complete();
			report();
			confirm.hidden = true;
			cancel.hidden = true;
			const link = canTry ? open : details;
			link.hidden = false;
			link.setAttribute("href", href(`/apps/${app.id}/?ref=${app.revision}`));
			status.textContent = "Review complete. Choose how to continue.";
			link.focus();
		} else {
			reviewed = key;
			status.textContent =
				"The source matches the version in the public directory.";
		}
	}
	const visit = () => {
		metrics.open();
		report();
		render(false);
	};
	visit();
	confirm.addEventListener("click", () => render(true));
	cancel.addEventListener("click", () => {
		reviewed = "";
		panel.hidden = true;
		cancel.hidden = true;
		resume.hidden = false;
		status.textContent = "Review canceled. No action was taken.";
		resume.focus();
	});
	resume.addEventListener("click", () => {
		render(false);
		if (!confirm.hidden) confirm.focus();
	});
	window.addEventListener("pageshow", (event) => {
		if (event.persisted) visit();
	});
	window.addEventListener("popstate", () => {
		if (location.hash !== "#main") visit();
	});
}
