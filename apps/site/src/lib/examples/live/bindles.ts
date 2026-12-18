import { type BindleDefinition, bindle } from "@hobo/bindles";
import { isJsonString } from "@hobo/core/json";
import { workflow } from "./github/workflow.js";
import type { Workload } from "./types.js";

export const checkout = bindle("checkout-test", (b) => ({
	test: b.job(() => workflow),
}));

export function appBindle(
	kind: Workload,
	source?: () => string,
): BindleDefinition {
	switch (kind) {
		case "gateway":
		case "sandbox":
			return bindle(kind, (b) => ({ relay: b.api(source) }));
		case "workerd":
			return bindle("seat-booking", (b) => {
				const bookings = b.data();
				return { bookings, site: b.web(source).dependsOn(bookings) };
			});
		case "agent":
		case "native":
		case "hello":
		case "todo":
			return bindle(kind, (b) => ({ site: b.web(source) }));
	}
}

export function describeBindle(id: Workload | "ci") {
	const definition = id === "ci" ? checkout : appBindle(id);
	const kinds = Object.values(definition.resources).map(
		(resource) => resource.kind,
	);
	const entry = kinds.find(
		(kind) => kind === "job" || kind === "api" || kind === "web",
	);
	if (!entry) throw new Error("No runnable resource for " + definition.name);
	return { name: definition.name, entry, shared: kinds.includes("data") };
}

export function materialize(definition: BindleDefinition) {
	for (const name of Object.keys(definition.resources)) {
		const entry = definition.entrypoint(name);
		if (!entry) continue;
		const source = entry();
		if (isJsonString(source) && source.length) return source;
	}
	throw new Error("Missing runnable entry for " + definition.name);
}
