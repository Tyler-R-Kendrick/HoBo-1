import { camp } from "@hobo/camps";
import { CampManagement } from "@hobo/cd-core";
import { junction } from "@hobo/junctions";
import { defineStation, registerProviderYard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import { describe, expect, it } from "vitest";
import {
	CD_MANAGEMENT_LABEL,
	loadTopologyFiles,
	parseTopologyExports,
} from "../src/cd-topology.js";
import type { YardDelivery } from "../src/cd-yard-contract.js";

const scope = { stationId: "control", tenant: "tenant", source: "yard.ts" };
const productId = "vendor.image/v1";

function configured(name: string) {
	return registerProviderYard(
		yard(name, {
			provider: "vendor",
			bindings: [{ profile: "container/v1", productId }],
			camps: [
				camp("production"),
				camp("preview", { labels: { [CD_MANAGEMENT_LABEL]: "observe-only" } }),
			],
		}),
		{
			mappings: {
				container: {
					build() {
						throw new Error("Building an artifact is forbidden");
					},
				},
			},
			providers() {
				throw new Error("Discovery must not open provider sessions");
			},
		},
	);
}

const source = configured("source");
const target = configured("target");
const duplicate = configured("target");
const yards = [source, target];
const station = defineStation(scope.stationId, {
	yards,
	isolation: { tenant: scope.tenant },
});
const delivery: YardDelivery = {
	mode: "prebuilt",
	productId,
	kinds: ["oci"],
	yard: target,
	prepare() {
		throw new Error("Discovery must not prepare a deployment");
	},
};
const link = junction("main", { yards });
const moduleExports = { station, junctions: [link], deliveries: [delivery] };

describe("Station registered delivery", () => {
	it("derives routes only for a connected, bound Yard without changing its identity or Camp management", async () => {
		const result = await loadTopologyFiles(["registry.ts", "inventory.ts"], {
			...scope,
			cwd: process.cwd(),
			importModule: async (path) =>
				path.endsWith("registry.ts")
					? { default: moduleExports, yards: [source] }
					: { yards: [configured("inventory")] },
		});
		expect(result.ok, result.ok ? "" : result.message).toBe(true);
		if (!result.ok) return;
		expect(result.value).toHaveLength(6);
		expect(result.value.map((entry) => entry.campId)).toContain(
			"inventory/inventory/preview",
		);
		expect(
			result.value.find((camp) => camp.campId === "target/preview"),
		).toMatchObject({
			provider: "vendor",
			management: CampManagement.OBSERVE_ONLY,
			stationId: "control",
		});
		expect([...(result.routes?.keys() ?? [])]).toEqual([
			"target/preview",
			"target/production",
		]);
		const route = result.routes?.get("target/production");
		expect(route?.yard).toBe(target);
		expect(route?.junction).toBe("main");
		expect(route?.deliveries[0]?.prepare).toBe(delivery.prepare);
	});

	it("permits a shared peer when each destination has one unambiguous Junction", () => {
		const other = configured("other");
		const result = parseTopologyExports(
			{
				station: defineStation(scope.stationId, {
					yards: [...yards, other],
					isolation: station.isolation,
				}),
				junctions: [
					link,
					junction("backup", {
						yards: [source, other],
						manifests: {
							other: { region: "us-east-1", capabilities: ["public-mtls"] },
						},
					}),
				],
				deliveries: [delivery, { ...delivery, yard: other }],
			},
			scope,
		);
		expect(result.ok, result.ok ? "" : result.message).toBe(true);
		if (!result.ok) return;
		expect(result.routes?.get("target/production")?.junction).toBe("main");
		expect(result.routes?.get("other/production")?.junction).toBe("backup");
		expect(result.routes?.has("source/production")).toBe(false);
	});

	it("refuses substitution of a station, tenant, serialized topology or repeated registration", async () => {
		for (const options of [
			{ ...scope, stationId: "other" },
			{ ...scope, tenant: "other" },
		])
			expect(parseTopologyExports(moduleExports, options)).toMatchObject({
				ok: false,
				code: "cd-topology-station-mismatch",
			});
		expect(
			parseTopologyExports(moduleExports, { ...scope, source: "yard.json" }),
		).toMatchObject({ ok: false, code: "cd-topology-invalid" });
		expect(
			await loadTopologyFiles(["one.ts", "two.ts"], {
				...scope,
				cwd: process.cwd(),
				importModule: async () => moduleExports,
			}),
		).toMatchObject({ ok: false, code: "cd-topology-invalid" });
	});

	it("refuses disconnected, ambiguous, forged, blocked and build-only routes", () => {
		for (const patch of [
			{ yards: [duplicate] },
			{ junctions: [junction("main", { yards: [source, duplicate] })] },
			{
				junctions: [
					junction("main", {
						yards,
						manifests: { source: { residency: ["eu"] } },
					}),
				],
			},
			{ junctions: [{ ...link, members: [link.members[0]] }] },
			{ junctions: [link, junction("other", { yards })] },
			{ junctions: [] },
			{ station: { ...station, yardRefs: ["target"] } },
			{ deliveries: [{ ...delivery, yard: duplicate }] },
			{ deliveries: [delivery, delivery] },
			{ deliveries: [{ ...delivery, productId: "vendor.unbound/v1" }] },
			{ deliveries: [{ ...delivery, mode: "source" }] },
			{ deliveries: [{ ...delivery, prepare: undefined }] },
		])
			expect(
				parseTopologyExports({ ...moduleExports, ...patch }, scope),
			).toMatchObject({ ok: false, code: "cd-topology-invalid" });
	});
});
