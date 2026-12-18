import { managed } from "./managed.mts";
import {
	isJsonObject,
	type JsonObject,
} from "../../../../apps/cli/dist/json.js";
import type { ClientRequest } from "../../../../apps/cli/dist/mcp-store-choice.js";
import { createOwnerDevice } from "../../../../apps/cli/dist/owner-device.js";
import { RELAY_SETUP_ENTRIES } from "../../../../apps/relay/dist/preflight.js";

const entries = new Map(RELAY_SETUP_ENTRIES.map((item) => [item.name, item]));
export function fields(names: readonly string[]) {
	return names.flatMap((name) => {
		const entry = entries.get(name);
		if (!entry || managed(name)) return [];
		return [
			{
				name,
				title: entry.title.replace(/ id$/, " ID"),
				hint:
					name === "HOBO_CI_CONFIG_JSON"
						? "The existing relay configuration document in JSON."
						: entry.description,
			},
		];
	});
}
export function form(params: JsonObject) {
	const schema = params.requestedSchema;
	if (
		params.mode !== "form" ||
		!isJsonObject(schema) ||
		schema.type !== "object" ||
		!isJsonObject(schema.properties) ||
		!Array.isArray(schema.required)
	)
		return;
	const keys = Object.keys(schema.properties);
	if (
		!keys.length ||
		keys.length !== schema.required.length ||
		!keys.every(
			(key) => Array.isArray(schema.required) && schema.required.includes(key),
		)
	)
		return;
	const review = keys.length === 1 && keys[0] === "approved";
	for (const [key, prop] of Object.entries(schema.properties)) {
		if (
			!isJsonObject(prop) ||
			prop.type !== (review ? "boolean" : "string") ||
			(!review && (!entries.has(key) || managed(key)))
		)
			return;
	}
	return { review, fields: review ? [] : fields(keys) };
}
export function broker(
	revision: string,
	signal: AbortSignal,
	clock = Date.now,
) {
	let device: ReturnType<typeof createOwnerDevice> | undefined;
	let open = false;
	let paired = false;
	let deadline = 0;
	function close() {
		device?.close();
		device = undefined;
		open = false;
		paired = false;
	}
	signal.addEventListener("abort", close, { once: true });
	const request: ClientRequest = async (method, params) => {
		const prompt = form(params);
		if (signal.aborted || method !== "elicitation/create" || !prompt || open)
			return { action: "decline" };
		if (!device?.active()) {
			device = createOwnerDevice(revision, clock);
			paired = false;
			deadline = device.expires;
		}
		const channel = device;
		open = true;
		try {
			if (!paired) {
				if (!(await channel.paired) || !channel.active())
					return { action: "cancel" };
				paired = true;
				deadline = clock() + 1800000;
			}
			const answer = await channel.request(method, {
				mode: "form",
				review: prompt.review,
				fields: prompt.fields,
			});
			return answer ?? { action: "cancel" };
		} finally {
			open = false;
		}
	};
	return {
		request,
		close,
		tick: () => device?.active(),
		state: (local: boolean) =>
			open && device?.active()
				? {
						fingerprint: device.fingerprint,
						paired,
						deadline,
						...(local && !paired ? { code: device.code } : {}),
					}
				: undefined,
		exchange: (packet: JsonObject) =>
			open ? device?.packet(packet) : undefined,
	};
}
