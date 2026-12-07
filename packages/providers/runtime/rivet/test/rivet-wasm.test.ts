import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseJsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

describe("rivetkit wasm live", () => {
	it("imports the wasm runtime package and exposes isolate primitives", async () => {
		const wasm = await import("@rivetkit/rivetkit-wasm");
		expect(wasm.start instanceof Function).toBe(true);
		expect(wasm.ActorContext || wasm.SqliteDb).toBeTruthy();
	});

	it("does not claim Component Model / WIT guest ABI", () => {
		const pkgPath = join(
			dirname(require.resolve("@rivetkit/rivetkit-wasm")),
			"package.json",
		);
		const pkg = parseJsonObject(readFileSync(pkgPath, "utf8"));
		expect(pkg.name).toBe("@rivetkit/rivetkit-wasm");
		expect(JSON.stringify(pkg).toLowerCase()).not.toMatch(/component model/);
		expect(JSON.stringify(pkg).toLowerCase()).not.toMatch(/\bwit\b/);
	});
});
