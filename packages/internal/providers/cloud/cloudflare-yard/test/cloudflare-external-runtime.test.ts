import { describe, expect, it } from "vitest";
import {
	cloudflareExternalEndpoints,
	inspectCloudflareWorker,
} from "../src/cloudflare-runtime.js";
import worker, { application } from "./fixtures/cloudflare-external-worker.js";

describe("external Worker endpoint binding", () => {
	it("provides only verified declared endpoints during the request", async () => {
		const descriptor = inspectCloudflareWorker(worker)?.bindings[0];
		expect(descriptor?.kind).toBe("external");
		if (descriptor?.kind !== "external")
			throw new Error("missing endpoint binding");
		const response = await worker.fetch(new Request("https://worker.test"), {
			[descriptor.env]: [true, JSON.stringify(descriptor.endpoints)],
		});
		expect(await response.json()).toEqual({
			api: "https://catalog.example/v1",
		});
		await expect(
			worker.fetch(new Request("https://worker.test"), {
				[descriptor.env]: [false, JSON.stringify(descriptor.endpoints)],
			}),
		).rejects.toThrow("external endpoint binding is unavailable");
		await expect(
			worker.fetch(new Request("https://worker.test"), {
				[descriptor.env]: [true, "[]"],
			}),
		).rejects.toThrow("external endpoint binding is unavailable");
	});

	it.each([
		"http://example.test/",
		"https://user:password@example.test/",
		"https://example.test/?token=secret",
		"https://example.test/#secret",
		"https://example.test/?",
		"https://example.test/#",
		"not a URL",
	])("rejects an unsafe endpoint %s", (url) => {
		const declaration = application.resources.catalog;
		if (!declaration) throw new Error("missing declaration");
		const annotation = declaration.annotations[0];
		if (!annotation) throw new Error("missing annotation");
		expect(() =>
			cloudflareExternalEndpoints({
				...declaration,
				annotations: [
					{
						...annotation,
						config: {
							runtime: "none",
							kind: "external",
							endpoints: { api: url },
						},
					},
				],
			}),
		).toThrow();
	});

	it("accepts marketplace ownership but rejects connection strings and missing endpoints", () => {
		const declaration = application.resources.catalog;
		if (!declaration) throw new Error("missing declaration");
		const annotation = declaration.annotations[0];
		if (!annotation) throw new Error("missing annotation");
		const withConfig = (config: typeof annotation.config) => ({
			...declaration,
			annotations: [{ ...annotation, config }],
		});
		const config = {
			runtime: "none",
			kind: "external",
			endpoints: { api: "https://catalog.example/v1" },
		};
		expect(
			cloudflareExternalEndpoints(
				withConfig({
					...config,
					managedBy: { provider: "marketplace", via: "marketplace" },
				}),
			),
		).toEqual([{ name: "api", url: "https://catalog.example/v1" }]);
		expect(() =>
			cloudflareExternalEndpoints(
				withConfig({ ...config, connectionString: "secret" }),
			),
		).toThrow();
		expect(() =>
			cloudflareExternalEndpoints(withConfig({ ...config, endpoints: {} })),
		).toThrow();
		expect(() =>
			cloudflareExternalEndpoints(
				withConfig({
					...config,
					managedBy: { provider: "marketplace", via: "other" },
				}),
			),
		).toThrow();
	});
});
