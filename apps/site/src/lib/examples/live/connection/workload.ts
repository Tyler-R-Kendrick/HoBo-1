import {
	isJsonArray,
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonTree,
} from "../../../json-inspect.js";
import { service } from "./providers.js";
import { entry, type OwnerStore, type Project } from "./store.js";

export async function allowedServices(
	store: OwnerStore,
	project: Project,
	names?: Set<string>,
) {
	const name = entry(project, "enabled");
	if (names && !names.has(name)) return new Set<string>();
	const ids = parseJsonTree(await store.resolve(`owner://${name}`));
	if (!isJsonArray(ids) || !ids.every(isJsonString))
		throw Error("Check the provider list.");
	return new Set(
		ids.filter(
			(id) => service(id) && (!names || names.has(entry(project, id))),
		),
	);
}

export async function authorizedWorkload(
	store: OwnerStore,
	project: Project,
	body: JsonObject,
	selected?: Set<string>,
) {
	const { input, saved, kind } = body;
	if (
		(kind !== "gateway" && kind !== "sandbox") ||
		body.id ||
		!isJsonArray(saved) ||
		!saved.length ||
		saved.length > 4 ||
		!saved.every(isJsonString) ||
		!isJsonObject(input) ||
		input.endpoints !== undefined
	)
		throw Error("Invalid provider choice.");
	const allowed = await allowedServices(store, project);
	if (
		saved.some(
			(id) =>
				!allowed.has(id) ||
				(selected && !selected.has(id)) ||
				service(id)?.kind !== kind,
		)
	)
		throw Error("Provider not connected.");
	const keys: Record<string, string> = {};
	for (const id of saved)
		keys[id] = await store.resolve(`owner://${entry(project, id)}`);
	if (kind === "gateway") {
		const once = isJsonObject(input.keys) ? input.keys : {};
		return {
			...body,
			kind,
			input: { ...input, keys: { ...once, ...keys } },
		} as const;
	}
	return { ...body, kind, input: { ...input, ...keys } } as const;
}
