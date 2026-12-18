import { parseAppDirectory } from "../../_generated/cue/data_models/parse.js";
import { parseJsonTree } from "../json-inspect.js";
import {
	browserEvidence,
	directoryMatch,
	evidenceLabel,
} from "./app-directory.js";

export function connectDirectory() {
	const root = document.querySelector<HTMLElement>("[data-directory]");
	const form = root?.querySelector("form");
	const results = root?.querySelector("#results");
	const empty = root?.querySelector<HTMLElement>("[data-empty]");
	if (!root?.dataset.directory || !form || !results || !empty) return;
	const { apps } = parseAppDirectory(parseJsonTree(root.dataset.directory));
	const controls = Array.from(form.querySelectorAll("input,select"));
	const rows = apps.map((app) => ({
		app,
		row: root.querySelector<HTMLElement>(`[data-app="${app.id}"]`),
	}));
	const refresh = () => {
		const params = new URLSearchParams();
		for (const [name, value] of new FormData(form)) {
			if (value instanceof File || !value.trim()) continue;
			params.set(name, value.trim());
		}
		const now = Date.now();
		let visible = 0;
		for (const { app, row } of rows) {
			if (!row) continue;
			row.hidden = !directoryMatch(app, params, now);
			if (!row.hidden) visible++;
			const info = row.querySelector<HTMLElement>("[data-result]");
			if (!info || !app.check) continue;
			const status = browserEvidence(app, now);
			info.textContent =
				status === "never-run"
					? evidenceLabel[status]
					: `${evidenceLabel[status]} · ${app.check.checked}`;
			info.dataset.current = String(status === "current");
		}
		results.textContent = `${visible} ${visible === 1 ? "app" : "apps"}`;
		empty.hidden = visible !== 0;
		return params;
	};
	function restore() {
		const params = new URLSearchParams(location.search);
		for (const input of controls) {
			if (
				!(
					input instanceof HTMLInputElement ||
					input instanceof HTMLSelectElement
				)
			)
				continue;
			const value = params.get(input.name) ?? "";
			if (input instanceof HTMLInputElement && input.type === "checkbox")
				input.checked = value === input.value;
			else {
				input.value = value.slice(0, 100);
				if (input instanceof HTMLSelectElement && input.selectedIndex < 0)
					input.selectedIndex = 0;
				if (input instanceof HTMLSelectElement && input.value)
					input.closest("details")?.setAttribute("open", "");
			}
		}
		refresh();
	}
	const apply = () => {
		const query = refresh().toString();
		const next = location.pathname + (query ? `?${query}` : "");
		if (next !== location.pathname + location.search)
			history.pushState(null, "", next);
	};
	form.hidden = false;
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		apply();
	});
	form.addEventListener("change", apply);
	form.addEventListener("input", refresh);
	form.addEventListener("reset", () => queueMicrotask(apply));
	empty.querySelector("button")?.addEventListener("click", () => {
		form.reset();
		form.querySelector("input")?.focus();
	});
	window.addEventListener("popstate", restore);
	window.addEventListener("pageshow", restore);
	document.addEventListener("visibilitychange", refresh);
	restore();
}
