import {
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "../../../json-inspect.js";

type Send = (path: string, body: JsonObject) => Promise<JsonObject>;
const prefix = "hobo:receipt:";
const current = new Map<string, string>();

function receipts(id: string) {
	try {
		for (let i = 0; i < localStorage.length; i++) {
			const key = localStorage.key(i);
			if (!key?.startsWith(prefix)) continue;
			const ticket = localStorage.getItem(key);
			if (ticket) current.set(key.slice(prefix.length), ticket);
		}
	} catch {}
	return id ? [current.get(id) ?? ""] : Array.from(current.values()).slice(-8);
}

function solve(challenge: JsonObject) {
	const base =
		document.querySelector<HTMLElement>("[data-guide]")?.dataset.base;
	if (!base) throw Error("Missing examples URL.");
	return new Promise<JsonObject>((resolve, reject) => {
		const worker = new Worker(base + "challenge.mjs", { type: "module" });
		const stop = () => {
			worker.terminate();
			clearTimeout(timer);
		};
		const fail = () => {
			stop();
			reject(
				new Error("Cloudflare verification failed. Nothing was published."),
			);
		};
		const timer = setTimeout(fail, 120000);
		worker.onerror = fail;
		worker.onmessage = (event) => {
			if (!isJsonObject(event.data)) return fail();
			stop();
			resolve(event.data);
		};
		worker.postMessage(challenge);
	});
}

export async function edgeRequest(path: string, body: JsonObject, send: Send) {
	const tickets = receipts(isJsonString(body.id) ? body.id : "");
	let payload: JsonObject = { body, receipts: tickets };
	if (path === "deploy") {
		try {
			localStorage.setItem("hobo:storage-check", "1");
			localStorage.removeItem("hobo:storage-check");
		} catch {
			throw Error(
				"Allow site storage to save your private claim before publishing.",
			);
		}
		if (body.provider === "cloudflare") {
			const { data } = await send("challenge", {
				body: { provider: body.provider, consent: body.consent === true },
				receipts: [],
			});
			if (!isJsonObject(data)) throw Error("Missing Cloudflare verification.");
			payload = { ...payload, proof: await solve(data) };
		}
	}
	const { data, receipt, active } = await send(path, payload);
	if (!isJsonObject(data)) throw Error("Invalid server response.");
	if (isJsonString(receipt) && isJsonString(data.id)) {
		current.set(data.id, receipt);
		try {
			localStorage.setItem(prefix + data.id, receipt);
		} catch {}
	}
	if (path === "list" && Array.isArray(active)) {
		for (const [key, ticket] of current) {
			if (tickets.includes(ticket) && !active.includes(key)) {
				current.delete(key);
				try {
					localStorage.removeItem(prefix + key);
				} catch {}
			}
		}
	}
	return data;
}
