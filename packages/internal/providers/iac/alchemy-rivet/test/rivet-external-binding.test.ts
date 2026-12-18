import { expect, it, vi } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	createRivetBindleMessagingApplication,
	inspectRivetBindleMessagingApplication,
} from "../src/rivet-bindle-messaging.js";

function definition() {
	return bindle("shop", (b) => {
		const catalog = b.external({
			endpoints: { api: "https://catalog.example/v1" },
		});
		return { catalog, web: b.web().dependsOn(catalog) };
	});
}

it("binds a declared external endpoint to a Rivet application and rechecks the host claim", async () => {
	const input = definition();
	let allowed = true;
	let applicationKeys: string[] = [];
	const verifyExternal = vi.fn(() => allowed);
	const app = createRivetBindleMessagingApplication({
		mode: "topicless",
		actorName: "web",
		environmentDigest: `sha256:${"a".repeat(64)}`,
		verifyScope: () => true,
		authorize: () => true,
		bindle: {
			bindleName: input.name,
			applicationName: "web",
			resources: input.resources,
			edges: input.edges,
			bindings: [],
		},
		queues: [],
		now: () => 1000,
		verifyQueue: () => true,
		verifyExternal,
		application: (
			_queues,
			_documents,
			_kv,
			_buckets,
			_jobs,
			_schedules,
			externals,
		) => {
			applicationKeys = Object.keys(externals);
			return async () => Response.json(externals.external("catalog"));
		},
	});
	const capture = inspectRivetBindleMessagingApplication(app);
	expect(capture?.externals).toHaveLength(1);
	const handler = app.application.http.entrypoint();
	expect(applicationKeys).toEqual(["external"]);
	expect(
		await (await handler(new Request("https://shop.example"))).json(),
	).toEqual({ status: "ok", endpoints: { api: "https://catalog.example/v1" } });
	expect(verifyExternal).toHaveBeenCalledWith(
		expect.objectContaining({
			bindleName: "shop",
			applicationName: "web",
			endpoints: { api: "https://catalog.example/v1" },
		}),
	);
	allowed = false;
	expect(
		await (await handler(new Request("https://shop.example"))).json(),
	).toEqual({ status: "denied", reason: "unavailable" });
	app.externals.revoke();
	expect(inspectRivetBindleMessagingApplication(app)).toBeUndefined();
});

it("rejects an external dependency without a host verifier", () => {
	const input = definition();
	expect(() =>
		createRivetBindleMessagingApplication({
			mode: "topicless",
			actorName: "web",
			environmentDigest: `sha256:${"a".repeat(64)}`,
			verifyScope: () => true,
			authorize: () => true,
			bindle: {
				bindleName: input.name,
				applicationName: "web",
				resources: input.resources,
				edges: input.edges,
				bindings: [],
			},
			queues: [],
			now: () => 1000,
			verifyQueue: () => true,
			application: () => async () => new Response("unused"),
		}),
	).toThrow("RIVET_SOURCE_INVALID");
});
