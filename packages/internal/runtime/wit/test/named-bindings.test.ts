import { expect, it, vi } from "vitest";
import {
	NAMED_BINDING_KINDS,
	renderNamedBindleImports,
} from "../src/named-bindings.js";

it("renders the canonical interface for every supported host kind", () => {
	for (const kind of Object.keys(NAMED_BINDING_KINDS) as Array<
		keyof typeof NAMED_BINDING_KINDS
	>) {
		const output = renderNamedBindleImports([{ name: "resource", kind }]);
		expect(output).toContain("import %resource: interface {");
		expect(output).toContain("async func(");
		expect(output).not.toMatch(/^\s*use\s/mu);
	}
});

it("rejects sparse arrays, proxies and accessors without invoking them", () => {
	const name = vi.fn(() => "first");
	const declaration = {
		get name() {
			return name();
		},
		kind: "job" as const,
	};
	expect(() => renderNamedBindleImports([declaration])).toThrow(
		"invalid_declaration",
	);
	expect(name).not.toHaveBeenCalled();
	const sparse: Array<{ name: string; kind: "job" }> = [];
	sparse.length = 1;
	expect(() => renderNamedBindleImports(sparse)).toThrow(
		"invalid_declarations",
	);
	expect(() =>
		renderNamedBindleImports(
			new Proxy([{ name: "first", kind: "job" as const }], {}),
		),
	).toThrow("invalid_declarations");
	const revoked = Proxy.revocable(
		[{ name: "first", kind: "job" as const }],
		{},
	);
	revoked.revoke();
	expect(() => renderNamedBindleImports(revoked.proxy)).toThrow(
		"invalid_declarations",
	);
});

it("rejects ambiguous or unbounded declarations and escapes WIT keywords", () => {
	expect(() =>
		// oxlint-disable-next-line anti-slop/no-reflect-apply
		Reflect.apply(renderNamedBindleImports, undefined, [
			[{ name: "first", kind: "x".repeat(1000) }],
		]),
	).toThrow("invalid_declaration");
	expect(() => renderNamedBindleImports([])).toThrow("invalid_declarations");
	expect(() =>
		renderNamedBindleImports(
			Array.from({ length: 65 }, (_, index) => ({
				name: `job-${index}`,
				kind: "job" as const,
			})),
		),
	).toThrow("invalid_declarations");
	expect(() =>
		renderNamedBindleImports([
			{ name: "first", kind: "job" },
			{ name: "first", kind: "job" },
		]),
	).toThrow("invalid_declaration");
	expect(() =>
		renderNamedBindleImports([{ name: "Not-valid", kind: "job" }]),
	).toThrow("invalid_declaration");
	expect(renderNamedBindleImports([{ name: "world", kind: "job" }])).toContain(
		"import %world: interface",
	);
});
