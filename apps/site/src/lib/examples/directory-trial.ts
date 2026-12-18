import { parseAppListing } from "../../_generated/cue/data_models/parse.js";
import { isJsonArray, isJsonObject, parseJsonTree } from "../json-inspect.js";
import { href } from "../url.js";
import { trialAvailable } from "./app-directory.js";
import { parseExamplesCatalog } from "./catalog-contract.js";
import {
	createBrowserWitStationHost,
	waitForStation,
} from "./runtime/browser-station.js";

async function findTrial(id: string, digest: string, signal: AbortSignal) {
	const response = await fetch(href("/apps/trials.json"), {
		signal,
		redirect: "error",
		credentials: "omit",
	});
	if (!response.ok) throw new Error("Cannot load the app index");
	const catalog = parseJsonTree(await response.text());
	if (!isJsonArray(catalog)) throw new Error("Invalid app index");
	const rows = catalog.filter((row) => isJsonObject(row) && row.id === id);
	if (rows.length !== 1) throw new Error("Missing app");
	const bytes = new TextEncoder().encode(JSON.stringify(rows[0]));
	const hash = await crypto.subtle.digest("SHA-256", bytes);
	if (
		`sha256:${Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("")}` !==
		digest
	)
		throw new Error("The checked app changed");
	const [example] = parseExamplesCatalog(rows);
	if (example?.deployKind !== "browser-wit")
		throw new Error("No browser support");
	return example;
}

export function connectTrial() {
	const trial = document.querySelector<HTMLElement>("[data-listing]");
	const button = trial?.querySelector("button");
	const frame = trial?.querySelector("iframe");
	const message = trial?.querySelector('[role="status"]');
	if (!trial?.dataset.listing || !button || !frame || !message) return;
	if (
		!globalThis.WebAssembly ||
		!globalThis.crypto?.subtle ||
		!globalThis.crypto?.randomUUID ||
		!globalThis.AbortSignal?.timeout
	) {
		button.disabled = true;
		message.textContent =
			"Use a current browser with WebAssembly on a secure connection to start this trial.";
		return;
	}
	const app = parseAppListing(parseJsonTree(trial.dataset.listing));
	const sourceDigest = trial.dataset.sourceDigest;
	const label = button.textContent;
	let loading = false;
	let generation = 0;
	function stop() {
		generation++;
		loading = false;
		if (frame) {
			frame.hidden = true;
			frame.removeAttribute("src");
		}
		if (button) button.textContent = label;
	}
	const sync = () => {
		const pinned =
			!location.search || location.search === `?ref=${app.revision}`;
		const current =
			pinned && Boolean(sourceDigest) && trialAvailable(app, Date.now());
		if (!current) {
			stop();
			message.textContent = !pinned
				? "That revision doesn’t match this app. Return to the directory to review its current version."
				: "This trial needs a new check. You can still review the instructions.";
		}
		button.disabled = !current;
		button.ariaDisabled = String(loading || !current);
		return current;
	};
	button.addEventListener("click", async () => {
		if (loading || !sync() || !app.check || !sourceDigest) return;
		if (!frame.hidden) {
			stop();
			message.textContent = "Cleared. You can start again.";
			return;
		}
		const request = ++generation;
		loading = true;
		button.ariaDisabled = "true";
		message.textContent = "Starting in this tab…";
		try {
			const example = await findTrial(
				app.id,
				app.check.digest,
				AbortSignal.timeout(20000),
			);
			if (request !== generation) return;
			const stationId = `station:browser:${crypto.randomUUID()}:${app.id}`;
			const station = await createBrowserWitStationHost({
				assetBaseUrl: href("/examples/runtime"),
				exampleId: app.id,
				title: app.title,
				ui: example.ui,
				stationId,
				targetLabel: "This browser",
				runtime: example.runtime,
				expectedSourceDigest: sourceDigest,
			});
			try {
				if (request !== generation || !sync()) return;
				await waitForStation(frame, stationId, station.url);
			} finally {
				station.revoke();
			}
			if (request !== generation || !sync()) return;
			frame.hidden = false;
			button.textContent = "Reset and close";
			message.textContent = "Running in this tab.";
		} catch {
			if (request !== generation) return;
			stop();
			button.textContent = "Retry browser trial";
			message.textContent =
				"Couldn’t verify or start this version. Retry here to check the same app again.";
		} finally {
			if (request === generation) loading = false;
			sync();
		}
	});
	window.addEventListener("pageshow", sync);
	window.addEventListener("pagehide", () => {
		stop();
		message.textContent = "";
	});
	document.addEventListener("visibilitychange", sync);
	sync();
}
