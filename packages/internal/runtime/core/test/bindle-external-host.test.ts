import { expect, it, vi } from "vitest";
import { bindle } from "../../../core/bindles/src/bindle.js";
import { createBindleExternalScope } from "../src/bindle-external-host.js";

function graph(url = "https://catalog.example/v1") {
	return {
		bindleName: "shop",
		applicationName: "web",
		resources: {
			web: {
				name: "web",
				kind: "web",
				declaredAllow: [],
				dependsOn: ["external"],
			},
			catalog: {
				name: "catalog",
				kind: "external",
				declaredAllow: [],
				dependsOn: [],
				annotations: [
					{
						provider: "hobo",
						option: "dependency",
						config: {
							runtime: "none",
							kind: "external",
							endpoints: { api: url },
							managedBy: { provider: "partner", via: "marketplace" },
						},
					},
				],
			},
			other: {
				name: "other",
				kind: "external",
				declaredAllow: [],
				dependsOn: [],
				annotations: [
					{
						provider: "hobo",
						option: "dependency",
						config: {
							runtime: "none",
							kind: "external",
							endpoints: { api: "https://other.example/" },
						},
					},
				],
			},
		},
		edges: [{ from: "web", to: "catalog" }],
	};
}

it("derives the external grant and endpoints from an actual Bindle declaration", () => {
	const definition = bindle("shop", (b) => {
		const catalog = b.external({
			endpoints: { api: "https://catalog.example/v1" },
		});
		return { catalog, web: b.web().dependsOn(catalog) };
	});
	const scope = createBindleExternalScope(
		{
			bindleName: definition.name,
			applicationName: "web",
			resources: definition.resources,
			edges: definition.edges,
		},
		{ verify: () => true },
	);
	expect(scope.access.external("catalog")).toEqual({
		status: "ok",
		endpoints: { api: "https://catalog.example/v1" },
	});
});

it("captures only declared external dependencies and rechecks their exact claim", () => {
	const input = graph();
	const verify = vi.fn(() => true);
	const scope = createBindleExternalScope(input, { verify });
	expect(Object.keys(scope.access)).toEqual(["external"]);
	expect(Object.hasOwn(scope.access, "claims")).toBe(false);
	expect(scope.available()).toBe(true);
	const annotation = input.resources.catalog.annotations[0];
	if (!annotation) throw new Error("annotation missing");
	annotation.config.endpoints.api = "https://changed.example/";
	expect(scope.access.external("catalog")).toEqual({
		status: "ok",
		endpoints: { api: "https://catalog.example/v1" },
	});
	expect(verify).toHaveBeenCalledWith(
		expect.objectContaining({
			bindleName: "shop",
			applicationName: "web",
			grant: { resourceName: "catalog", allow: [] },
			endpoints: { api: "https://catalog.example/v1" },
			managedBy: { provider: "partner", via: "marketplace" },
		}),
	);
	expect(scope.access.external("other")).toEqual({
		status: "denied",
		reason: "unknown-resource",
	});
	scope.revoke();
	expect(scope.available()).toBe(false);
	expect(scope.access.external("catalog")).toEqual({
		status: "denied",
		reason: "unavailable",
	});
});

it.each([
	"http://catalog.example/",
	"https://user:pass@catalog.example/",
	"https://catalog.example/path?token=1",
	"https://catalog.example/path#fragment",
	"https://catalog.example/\\other",
	"https://catalog.example/\nother",
	"https://catalog.example/\uD800",
	`https://catalog.example/${"x".repeat(2049)}`,
])("rejects an unsupported endpoint before granting it", (url) => {
	expect(() =>
		createBindleExternalScope(graph(url), { verify: () => true }),
	).toThrow("bindle_external.invalid_binding");
});

it("bounds reentrant authorization without disclosing a nested binding", () => {
	let scope: ReturnType<typeof createBindleExternalScope> | undefined;
	let nested:
		| ReturnType<NonNullable<typeof scope>["access"]["external"]>
		| undefined;
	scope = createBindleExternalScope(graph(), {
		verify: () => {
			nested = scope?.access.external("catalog");
			return true;
		},
	});
	expect(scope.access.external("catalog").status).toBe("ok");
	expect(nested).toEqual({ status: "denied", reason: "unavailable" });
});

it("denies failed authorization and quarantines asynchronous authority", () => {
	const verify = vi.fn().mockRejectedValue(new Error("unavailable"));
	const scope = createBindleExternalScope(graph(), { verify });
	expect(Reflect.ownKeys(scope.access)).toEqual(["external"]);
	expect(JSON.stringify(scope.access)).not.toContain("catalog.example");
	expect(scope.access.external("catalog")).toEqual({
		status: "denied",
		reason: "unavailable",
	});
	expect(scope.access.external("catalog")).toEqual({
		status: "denied",
		reason: "unavailable",
	});
	expect(verify).toHaveBeenCalledOnce();
});

it("does not reuse an earlier authorization decision", () => {
	const verify = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
	const scope = createBindleExternalScope(graph(), { verify });
	expect(scope.access.external("catalog").status).toBe("ok");
	expect(scope.access.external("catalog")).toEqual({
		status: "denied",
		reason: "unavailable",
	});
	expect(verify).toHaveBeenCalledTimes(2);
});

it("compares declarations with the captured external claim", () => {
	const input = graph();
	const scope = createBindleExternalScope(input, { verify: () => true });
	expect(
		scope.matchesDeclaration("catalog", input.resources.catalog.annotations),
	).toBe(true);
	expect(
		scope.matchesDeclaration("other", input.resources.other.annotations),
	).toBe(false);
	const annotation = input.resources.catalog.annotations[0];
	if (!annotation) throw new Error("annotation missing");
	annotation.config.endpoints.api = "https://changed.example/";
	expect(
		scope.matchesDeclaration("catalog", input.resources.catalog.annotations),
	).toBe(false);
	const revoked = Proxy.revocable([], {});
	revoked.revoke();
	expect(scope.matchesDeclaration("catalog", revoked.proxy)).toBe(false);
	scope.revoke();
	expect(
		scope.matchesDeclaration("catalog", graph().resources.catalog.annotations),
	).toBe(false);
});

it("rejects malformed graphs and never invokes annotation getters", () => {
	const input = graph();
	input.edges = [];
	expect(() =>
		createBindleExternalScope(input, { verify: () => true }),
	).toThrow("invalid_binding");
	const getter = vi.fn(() => "https://catalog.example/");
	const altered = graph();
	const annotation = altered.resources.catalog.annotations[0];
	if (!annotation) throw new Error("annotation missing");
	Object.defineProperty(annotation.config.endpoints, "api", {
		enumerable: true,
		get: getter,
	});
	expect(() =>
		createBindleExternalScope(altered, { verify: () => true }),
	).toThrow("invalid_binding");
	expect(getter).not.toHaveBeenCalled();
	const proxied = graph();
	const revoked = Proxy.revocable([], {});
	revoked.revoke();
	Object.defineProperty(proxied.resources.catalog, "annotations", {
		value: revoked.proxy,
		enumerable: true,
	});
	expect(() =>
		createBindleExternalScope(proxied, { verify: () => true }),
	).toThrow("bindle_external.invalid_binding");
});
