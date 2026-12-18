import { isProviderYard } from "@hobo/stations/yard";
import { expect, it } from "vitest";
import { Catalog, Yard } from "../src/index.js";

it("keeps AWS inventory separate from configured HTTP deployment", () => {
	const inventory = Catalog({ name: "Primary", regions: ["us-east-1"] });
	expect(inventory.name).toBe("Primary");
	expect(inventory.bindings.length).toBeGreaterThan(0);
	expect(isProviderYard(inventory)).toBe(false);
	expect(() => Yard(JSON.parse("{}"))).toThrow();
});
