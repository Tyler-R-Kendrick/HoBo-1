import { bindle } from "@hobo/bindles";

export const runtime = {
	schemaVersion: "hobo.try-runtime/v1",
	resources: { line: { kind: "queue", initial: [] } },
	routes: [
		{ method: "GET", path: "/health", action: "health" },
		{ method: "GET", path: "/api/line", action: "list", resource: "line" },
		{ method: "POST", path: "/api/line", action: "enqueue", resource: "line" },
		{ method: "POST", path: "/api/next", action: "drain", resource: "line" },
	],
} as const;

export default bindle((b) => {
	const line = b.queue().allow("enqueue", "dequeue");
	return { line, web: b.web().dependsOn(line) };
});
