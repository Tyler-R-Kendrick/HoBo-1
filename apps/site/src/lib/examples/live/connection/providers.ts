import type { JsonObject } from "../../../json-inspect.js";
import { providers } from "../gateway/catalog.js";
import { SANDBOX_PROVIDERS } from "../sandbox/providers.js";

export const services = [
	...providers.map(({ tag, name, keys }) => ({
		id: tag,
		name,
		url: keys,
		kind: "gateway" as const,
	})),
	...SANDBOX_PROVIDERS.map(({ id, label, keyUrl }) => ({
		id,
		name: label,
		url: keyUrl,
		kind: "sandbox" as const,
	})),
];

export const service = (id: string) => services.find((item) => item.id === id);
export const remembered = (root: HTMLElement, tag: string) =>
	root.dataset.remembered?.split(",").includes(tag) === true;

export function savedAccess(root: HTMLElement, saved: string[]): JsonObject {
	if (!saved.length) return {};
	return { saved, repo: root.dataset.project ?? "" };
}
