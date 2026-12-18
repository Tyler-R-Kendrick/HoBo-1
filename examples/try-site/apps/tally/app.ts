import { bindle } from "@hobo/bindles";

export const runtime = {
	schemaVersion: "hobo.try-runtime/v1",
	resources: { tally: { kind: "kv", initial: { count: 0 } } },
	routes: [
		{ method: "GET", path: "/health", action: "health" },
		{ method: "GET", path: "/api/tally", action: "read", resource: "tally" },
		{
			method: "POST",
			path: "/api/tally",
			action: "increment",
			resource: "tally",
		},
		{
			method: "DELETE",
			path: "/api/tally",
			action: "reset",
			resource: "tally",
		},
	],
} as const;

export default bindle((b) => {
	const tally = b.kv().allow("get", "set");
	return { tally, web: b.web().dependsOn(tally) };
});
