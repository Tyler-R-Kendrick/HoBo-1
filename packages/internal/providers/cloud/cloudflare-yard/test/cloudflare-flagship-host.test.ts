import { describe, expect, it } from "vitest";
import { createCloudflareFlagshipHost } from "../src/cloudflare-flagship-host.js";
import {
	bindleCloudflareWorker,
	type CloudflareBindleEntrypoint,
	cloudflareBindings,
	inspectCloudflareWorker,
} from "../src/cloudflare-runtime.js";
import { application as externalApplication } from "./fixtures/cloudflare-external-worker.js";

const request = {
	fallback: false,
	context: {
		targetingKey: "user-1",
		attributes: [{ key: "region", value: "west" }],
	},
};
const makeApp = (entrypoint: CloudflareBindleEntrypoint) => ({
	name: "shop",
	resources: {
		checkout: {
			kind: "flag",
			name: "checkout",
			stableId: "flag:checkout",
			declaredAllow: ["eval"],
			dependsOn: [],
			annotations: [],
		},
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["flag"],
			annotations: [],
		},
	},
	edges: [{ from: "web", to: "checkout" }],
	requirements: {},
	entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
});

describe("Cloudflare Flagship Worker host", () => {
	it("composes a Flagship evaluation with verified external endpoints", async () => {
		const base = makeApp((context) => async () => {
			const resources = cloudflareBindings(context);
			return Response.json({
				endpoint: resources.external("catalog"),
				flag: await resources.flag("checkout").evaluateBoolean(request),
			});
		});
		const catalog = externalApplication.resources.catalog;
		if (!catalog) throw new Error("external declaration missing");
		const app = {
			...base,
			resources: {
				...base.resources,
				web: { ...base.resources.web, dependsOn: ["flag", "external"] },
				catalog,
			},
			edges: [...base.edges, { from: "web", to: "catalog" }],
		};
		const native = {
			async getBooleanDetails() {
				return { flagKey: "checkout", value: true, reason: "STATIC" };
			},
		};
		const worker = bindleCloudflareWorker(
			app,
			"web",
			createCloudflareFlagshipHost({
				maxInFlight: 1,
				timeoutMs: 5000,
				verify: () => true,
			}),
		);
		const bindings = inspectCloudflareWorker(worker)?.bindings;
		const external = bindings?.find((binding) => binding.kind === "external");
		const flag = bindings?.find((binding) => binding.kind === "flagship");
		if (external?.kind !== "external" || flag?.kind !== "flagship")
			throw new Error("composed bindings missing");
		const environment = {
			[external.env]: [true, JSON.stringify(external.endpoints)],
			[flag.env]: native,
		};
		const response = await worker.fetch(
			new Request("https://app.test"),
			environment,
		);
		expect(await response.json()).toEqual({
			endpoint: { api: "https://catalog.example/v1" },
			flag: { tag: "evaluated", val: { value: true, reason: "STATIC" } },
		});
		await expect(
			worker.fetch(new Request("https://app.test"), {
				...environment,
				[external.env]: [false, JSON.stringify(external.endpoints)],
			}),
		).rejects.toThrow("external endpoint binding is unavailable");
	});

	it("binds the declared flag and revokes it after the request", async () => {
		let held:
			| ReturnType<
					ReturnType<typeof createCloudflareFlagshipHost>["createFlagScope"]
			  >["wit"]
			| undefined;
		const phases: string[] = [];
		const native = {
			async getBooleanDetails(
				key: string,
				fallback: boolean,
				context: Record<string, string>,
			) {
				expect(key).toBe("checkout");
				expect(fallback).toBe(false);
				expect(context).toEqual({ targetingKey: "user-1", region: "west" });
				return {
					flagKey: key,
					value: true,
					variant: "enabled",
					reason: "STATIC",
				};
			},
		};
		const app = makeApp((context) => async () => {
			held = cloudflareBindings(context).flag("checkout");
			return Response.json(await held.evaluateBoolean(request));
		});
		const host = createCloudflareFlagshipHost({
			maxInFlight: 1,
			timeoutMs: 5000,
			verify: (claim) => {
				phases.push(claim.phase);
				return claim.native === native;
			},
		});
		const worker = bindleCloudflareWorker(app, "web", host);
		const response = await worker.fetch(new Request("https://app.test"), {
			HOBO_RESOURCE_0: native,
		});
		expect(await response.json()).toEqual({
			tag: "evaluated",
			val: { value: true, variant: "enabled", reason: "STATIC" },
		});
		expect(phases).toEqual(["dispatch", "disclose"]);
		if (!held) throw new Error("flag scope missing");
		expect(await held.evaluateBoolean(request)).toEqual({
			tag: "denied",
			val: "forbidden",
		});
	});

	it("requires an explicit host and refuses the unsupported change operation", () => {
		const app = makeApp(() => async () => new Response(null));
		expect(() => bindleCloudflareWorker(app, "web")).toThrow(
			/explicit flag host/u,
		);
		const changed = {
			...app,
			resources: {
				...app.resources,
				checkout: { ...app.resources.checkout, declaredAllow: ["change"] },
			},
		};
		expect(() =>
			bindleCloudflareWorker(
				changed,
				"web",
				createCloudflareFlagshipHost({
					maxInFlight: 1,
					timeoutMs: 5000,
					verify: () => true,
				}),
			),
		).toThrow(/unsupported/u);
	});

	it("reports provider fallback and refuses a response for another flag", async () => {
		let flagKey = "checkout";
		const native = {
			async getBooleanDetails() {
				return {
					flagKey,
					value: false,
					reason: "ERROR",
					errorCode: "FLAG_NOT_FOUND",
				};
			},
		};
		const host = createCloudflareFlagshipHost({
			maxInFlight: 1,
			timeoutMs: 5000,
			verify: () => true,
		});
		const scope = host.createFlagScope({
			native,
			resourceName: "checkout",
			bindleName: "shop",
			applicationName: "web",
			allow: ["eval"],
			current: () => true,
		});
		expect(await scope.wit.evaluateBoolean(request)).toEqual({
			tag: "fallback",
			val: { value: false, reason: "ERROR", errorCode: "FLAG_NOT_FOUND" },
		});
		flagKey = "another";
		expect(await scope.wit.evaluateBoolean(request)).toEqual({
			tag: "denied",
			val: "unavailable",
		});
		scope.revoke();
	});

	it("passes special attribute names as own data properties", async () => {
		const native = {
			async getBooleanDetails(
				_key: string,
				_fallback: boolean,
				context: Record<string, string>,
			) {
				expect(Object.getPrototypeOf(context)).toBe(Object.prototype);
				expect(
					Object.getOwnPropertyDescriptor(context, "__proto__")?.value,
				).toBe("west");
				return { flagKey: "checkout", value: true };
			},
		};
		const scope = createCloudflareFlagshipHost({
			maxInFlight: 1,
			timeoutMs: 5000,
			verify: () => true,
		}).createFlagScope({
			native,
			resourceName: "checkout",
			bindleName: "shop",
			applicationName: "web",
			allow: ["eval"],
			current: () => true,
		});
		expect(
			await scope.wit.evaluateBoolean({
				fallback: false,
				context: { attributes: [{ key: "__proto__", value: "west" }] },
			}),
		).toEqual({ tag: "evaluated", val: { value: true } });
		scope.revoke();
	});

	it("rejects targeting-key collisions before calling Flagship", async () => {
		let calls = 0;
		const native = {
			async getBooleanDetails() {
				calls++;
				return { flagKey: "checkout", value: true };
			},
		};
		const host = createCloudflareFlagshipHost({
			maxInFlight: 1,
			timeoutMs: 5000,
			verify: () => true,
		});
		const scope = host.createFlagScope({
			native,
			resourceName: "checkout",
			bindleName: "shop",
			applicationName: "web",
			allow: ["eval"],
			current: () => true,
		});
		expect(
			await scope.wit.evaluateBoolean({
				fallback: false,
				context: { attributes: [{ key: "targetingKey", value: "other" }] },
			}),
		).toEqual({ tag: "denied", val: "invalid-argument" });
		expect(calls).toBe(0);
		scope.revoke();
	});
});
