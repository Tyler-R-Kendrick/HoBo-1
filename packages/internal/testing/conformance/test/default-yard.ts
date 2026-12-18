import type { SlotCatalog, YardBindingRow } from "@hobo/core/provider-mapping";
import { describe, expect, it } from "vitest";
export function describeDefaultYard(
	provider: string,
	bindings: SlotCatalog,
	profiles: readonly string[],
	defaultRegions: readonly string[],
	specFor: (options?: { regions: readonly string[] }) => {
		provider: string;
		regions: readonly string[];
		bindings: readonly YardBindingRow[];
	},
) {
	describe(`${provider} default Yard`, () => {
		it("files every entry under the slot the binding itself names", () => {
			for (const [slot, entries] of Object.entries(bindings)) {
				for (const entry of entries ?? []) {
					expect(entry.slot).toBe(slot);
				}
			}
		});
		it("names only published capability profiles", () => {
			for (const entries of Object.values(bindings)) {
				for (const entry of entries ?? []) {
					expect(profiles).toContain(entry.profile);
				}
			}
		});
		it("invents no properties on a catalog entry", () => {
			for (const entries of Object.values(bindings)) {
				for (const entry of entries ?? []) {
					expect(entry.properties).toEqual({});
				}
			}
		});
		it("freezes the catalog and its slot lists", () => {
			expect(Object.isFrozen(bindings)).toBe(true);
			for (const entries of Object.values(bindings)) {
				expect(Object.isFrozen(entries)).toBe(true);
			}
		});
		it("carries the provider id and the published default regions", () => {
			const spec = specFor();
			expect(spec.provider).toBe(provider);
			expect(spec.regions).toEqual(defaultRegions);
		});
		it("takes the caller's regions without reordering them", () => {
			const regions = ["z-west", "a-east"];
			expect(specFor({ regions }).regions).toEqual(regions);
		});
		it("emits one row per catalog entry, dropping none", () => {
			const declared = Object.values(bindings).reduce(
				(total, entries) => total + (entries?.length ?? 0),
				0,
			);
			expect(specFor().bindings).toHaveLength(declared);
		});
		it("sorts rows by (profile, productId, connectivityId)", () => {
			const keys = specFor().bindings.map(
				(row) =>
					`${row.profile} ${row.productId ?? ""} ${row.connectivityId ?? ""}`,
			);
			expect(keys).toEqual([...keys].sort());
		});
		it("carries no duplicate (profile, productId, connectivityId) triple", () => {
			const keys = specFor().bindings.map(
				(row) =>
					`${row.profile}|${row.productId ?? ""}|${row.connectivityId ?? ""}`,
			);
			expect(new Set(keys).size).toBe(keys.length);
		});
		it("omits the slot from a row, because rows key on the profile", () => {
			for (const row of specFor().bindings) {
				expect("slot" in row).toBe(false);
			}
		});
		it("is deterministic and frozen", () => {
			expect(specFor()).toEqual(specFor());
			const spec = specFor();
			expect(Object.isFrozen(spec)).toBe(true);
			expect(Object.isFrozen(spec.bindings)).toBe(true);
			expect(Object.isFrozen(spec.regions)).toBe(true);
		});
	});
}
