import { defineStation, isProviderYard } from "@hobo/stations/yard";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { Yard } from "../src/index.js";

it("registers the configured Worker mapping and SDK Layer", () => {
	const edge = Yard({ primitives: { workerModules: {} } });
	const [registered] = defineStation("edge", { yards: [edge] }).yards;
	expect(isProviderYard(edge)).toBe(true);
	expect(registered?.mappings.web).toBe(edge.mappings.web);
	expect(Layer.isLayer(edge.providers())).toBe(true);
});
