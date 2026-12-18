import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonTree,
} from "../../json-inspect.js";
import { edgeRequest } from "./edge/client.js";
import { type Copy, isApp, PROVIDERS, trustedURL } from "./types.js";

async function send(path: string, body: JsonObject): Promise<JsonObject> {
	let response: Response;
	try {
		response = await fetch("/api/live/" + path, {
			method: "POST",
			mode: "same-origin",
			credentials: "same-origin",
			redirect: "error",
			cache: "no-store",
			headers: { "Content-Type": "application/json", "X-HoBo-Example": "1" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(210_000),
		});
	} catch {
		throw new Error(
			"Connection lost. Reload to find any saved claims. Check the provider before retrying.",
		);
	}
	if (!response.headers.get("content-type")?.includes("application/json"))
		throw new Error("Open the HoBo companion to continue.");
	const value = parseJsonTree(await response.text());
	if (!isJsonObject(value)) throw new Error("Invalid companion response.");
	if (
		!response.ok &&
		isJsonObject(value.data) &&
		isJsonString(value.data.error)
	)
		throw Error(value.data.error);
	if (!response.ok)
		throw new Error(
			isJsonString(value.error) ? value.error : "The request failed.",
		);
	return value;
}
export async function post<T>(path: string, body: JsonObject = {}): Promise<T> {
	const value = document.querySelector("[data-guide][data-edge]")
		? await edgeRequest(path, body, send)
		: await send(path, body);
	return value as T;
}

export function githubURL(raw: string) {
	const url = new URL(raw);
	if (url.origin !== "https://github.com" || url.username || url.password)
		throw new Error("Unexpected GitHub URL.");
	return url.href;
}

export function link(label: string, url: string) {
	const a = document.createElement("a");
	a.href = url;
	a.target = "_blank";
	a.rel = "noopener noreferrer";
	a.textContent = label;
	return a;
}

export function formatCopy(card: Copy, refresh: () => Promise<void>) {
	const label = PROVIDERS[card.provider].label;
	const row = document.createElement("div");
	const head = document.createElement("strong");
	const details = document.createElement("p");
	const buttons = document.createElement("div");
	buttons.className = "copy-actions";
	row.append(head, details, buttons);
	const until = new Date(card.expiresAt);
	const expired = !(until.getTime() > Date.now());
	head.textContent =
		label +
		(expired
			? " · Claim window ended"
			: card.verified
				? isApp(card.kind)
					? " · Your site is live"
					: " · Relay online"
				: " · Unconfirmed");
	if (expired) return row;
	const url = card.url && trustedURL(card.url, card.provider, false);
	const time = until.toLocaleTimeString([], {
		hour: "numeric",
		minute: "2-digit",
		timeZoneName: "short",
	});
	details.textContent =
		(card.error ? card.error + " " : "") +
		PROVIDERS[card.provider].claimPhrase +
		" " +
		time +
		"." +
		" Copy the private link before closing HoBo.";
	const feedback = document.createElement("small");
	feedback.setAttribute("role", "status");
	row.append(feedback);
	function button(
		text: string,
		action: () => Promise<void>,
		group: HTMLElement = buttons,
	) {
		const button = document.createElement("button");
		button.type = "button";
		button.textContent = text;
		button.addEventListener("click", async () => {
			button.disabled = true;
			try {
				if (!(until.getTime() > Date.now()))
					throw new Error("The claim window ended.");
				await action();
			} catch (error) {
				feedback.textContent =
					error instanceof Error ? error.message : "Try again.";
			} finally {
				button.disabled = false;
			}
		});
		group.append(button);
	}
	if (url && card.verified && isApp(card.kind)) {
		const key = card.encrypted
			? sessionStorage.getItem("hobo-key-" + card.id)
			: null;
		const privateUrl = new URL(url);
		if (key) {
			privateUrl.hash = "key=" + key;
			buttons.append(link("Open my list", privateUrl.href));
			button("Copy list link", async () => {
				await navigator.clipboard.writeText(privateUrl.href);
				feedback.textContent =
					"Keep this link private. It unlocks your saved tasks.";
			});
		} else {
			buttons.append(link("Open site", url));
			if (card.encrypted)
				details.textContent +=
					" Use the private list link from the original tab to restore tasks.";
		}
	}
	if (url && !card.verified) button("Check again", refresh);
	async function claim() {
		const raw = (await post<{ url: string }>("claim", { id: card.id })).url;
		return trustedURL(raw, card.provider, true);
	}
	button("Claim on " + label, async () => {
		const target = window.open("about:blank", "_blank");
		if (!target) throw new Error("Allow a new tab or copy the claim link.");
		target.opener = null;
		try {
			const url = await claim();
			target.location.replace(url);
			feedback.textContent =
				"Finish signing in with " + label + " to take ownership.";
		} catch (error) {
			target.close();
			throw error;
		}
	});
	button("Copy claim link", async () => {
		await navigator.clipboard.writeText(await claim());
		feedback.textContent =
			"Private claim link copied. Open it in your browser to finish.";
	});
	if (url && !isApp(card.kind) && card.verified) {
		const more = document.createElement("details");
		const title = document.createElement("summary");
		title.textContent = "Use this relay in your app";
		const instructions = document.createElement("p");
		instructions.textContent =
			"Save the endpoint and secret key before closing HoBo. Send the key as a Bearer token.";
		more.append(title, instructions);
		const group = document.createElement("div");
		group.className = "copy-actions";
		more.append(group);
		row.append(more);
		button(
			"Copy endpoint",
			async () => {
				await navigator.clipboard.writeText(new URL("/run", url).href);
				feedback.textContent = "Copied the private relay endpoint.";
			},
			group,
		);
		button(
			"Copy relay key",
			async () => {
				const { token } = await post<{ token: string }>("access", {
					id: card.id,
				});
				await navigator.clipboard.writeText(token);
				feedback.textContent =
					"Copied the relay key. Save it privately before this session ends.";
			},
			group,
		);
	}
	return row;
}
