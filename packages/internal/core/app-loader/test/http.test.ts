import { describe, expect, it } from "vitest";
import { httpDefinitionFromModule } from "../src/index.js";

function handler(
	definition: NonNullable<ReturnType<typeof httpDefinitionFromModule>>,
) {
	const factory = definition.entrypoint("api");
	if (!factory) throw new Error("Missing real API entrypoint");
	const fetch = factory();
	if (!(fetch instanceof Function))
		throw new Error("Missing HTTP fetch function");
	return fetch as (request: Request) => Response | Promise<Response>;
}

describe("TypeScript HTTP application deployment loader", () => {
	it("invokes the async run port with real method, headers and parsed JSON, preserving status, headers and object binding", async () => {
		const definition = httpDefinitionFromModule("actual", {
			api: {
				async run(request) {
					return {
						status: 207,
						headers: { "x-app-method": request.method },
						body: {
							path: request.path,
							body: request.body,
							header: request.headers["x-proof"],
						},
					};
				},
			},
		});
		if (!definition) throw new Error("Application should be deployable");
		expect(definition.resources.api?.annotations).toContainEqual({
			provider: "hobo",
			option: "endpoint",
			config: { external: true },
		});
		const response = await handler(definition)(
			new Request("http://app.test/proof?q=1", {
				method: "POST",
				headers: { "content-type": "application/json", "x-proof": "actual" },
				body: JSON.stringify({ nested: { count: 3 } }),
			}),
		);
		expect(response.status).toBe(207);
		expect(response.headers.get("x-app-method")).toBe("POST");
		expect(await response.json()).toEqual({
			path: "/proof?q=1",
			body: { nested: { count: 3 } },
			header: "actual",
		});
	});

	it("keeps native Responses and handler exceptions intact", async () => {
		const response = new Response("created", {
			status: 201,
			headers: { "x-proof": "native" },
		});
		const direct = httpDefinitionFromModule("direct", {
			api: { run: () => response },
		});
		const failed = httpDefinitionFromModule("failed", {
			api: {
				async run() {
					throw new Error("application failed");
				},
			},
		});
		if (!direct || !failed)
			throw new Error("Applications should be deployable");
		expect(await handler(direct)(new Request("http://app.test/"))).toBe(
			response,
		);
		await expect(
			handler(failed)(new Request("http://app.test/")),
		).rejects.toThrow("application failed");
	});

	it.each(["fetch", "default-function", "default-object"] as const)(
		"serves explicit %s HTTP application exports",
		async (kind) => {
			const fetch = async (request: Request) =>
				new Response(new URL(request.url).pathname, { status: 202 });
			const surface =
				kind === "fetch"
					? { fetch }
					: kind === "default-function"
						? { default: fetch }
						: { default: { fetch } };
			const definition = httpDefinitionFromModule("fetch-app", surface);
			if (!definition) throw new Error("Application should be deployable");
			const response = await handler(definition)(
				new Request("http://app.test/executed"),
			);
			expect(response.status).toBe(202);
			expect(await response.text()).toBe("/executed");
		},
	);
});
