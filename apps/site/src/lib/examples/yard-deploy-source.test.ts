import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { GET } from "../../pages/examples/yards-deploy.json.js";
import {
	loadYardDeploySources,
	yardDeployByTarget,
} from "./yard-deploy-source.js";
import { composePoolDeploySource } from "./yard-deploy-source-contract.js";

describe("Yard deploy sources", () => {
	it("keeps Node fs out of the browser controller entry", async () => {
		const controllerPath = fileURLToPath(
			new URL("./controller.ts", import.meta.url),
		);
		const contractPath = fileURLToPath(
			new URL("./yard-deploy-source-contract.ts", import.meta.url),
		);
		const controller = await readFile(controllerPath, "utf8");
		const contract = await readFile(contractPath, "utf8");
		expect(controller).toContain("yard-deploy-source-contract");
		expect(controller).not.toContain('from "./yard-deploy-source.js"');
		expect(controller).not.toContain("node:fs");
		expect(contract).not.toContain("node:fs");
	});

	it("keeps yard deploy surfaces as modules that export a Yard", async () => {
		const sources = await loadYardDeploySources();
		for (const entry of sources) {
			expect(entry.source, entry.targetId).not.toMatch(/\bwaspApp\b/u);
			expect(entry.source, entry.targetId).not.toMatch(/\bcli\s*:/u);
			expect(entry.source, entry.targetId).not.toMatch(
				/examples\/try-site\/apps\//u,
			);
			expect(entry.source, entry.targetId).not.toMatch(/wasp-opensaas/u);
			expect(entry.source, entry.targetId).not.toMatch(/\bstationBootstrap\b/u);
			expect(entry.source, entry.targetId).not.toMatch(/\bcapabilities\s*:/u);
			expect(entry.source, entry.targetId).not.toMatch(/\bresourceClass\s*:/u);
			expect(entry.source, entry.targetId).toContain("export default");
		}
	});

	it("loads every Pool target deploy surface from the repository", async () => {
		const sources = await loadYardDeploySources();
		const map = yardDeployByTarget(sources);
		expect(map.has("cloudflare")).toBe(true);
		expect(map.has("railway")).toBe(false);
		expect(map.has("vercel")).toBe(false);
		expect(map.get("cloudflare")?.source).toContain("@hobo/yard-cloudflare");
		expect(map.get("netlify")?.source).toContain("@hobo/cloud-netlify");
	});

	it("imports each registered module even when the target and package names differ", () => {
		const composed = composePoolDeploySource({
			provision: [
				{ target: { id: "campus" } },
				{ target: { id: "overflow" } },
				{ target: { id: "campus" } },
			],
			yards: [
				{ targetId: "campus", moduleSpecifier: "@example/compute/production" },
				{ targetId: "overflow", moduleSpecifier: "./yards/overflow.deploy.js" },
			],
		});
		expect(composed.pathLabel).toBe("examples/try-site/station.deploy.ts");
		expect(composed.source).toContain(
			'import { defineStation } from "@hobo/stations/yard"',
		);
		expect(composed.source).toContain(
			'import yard1 from "@example/compute/production"',
		);
		expect(composed.source).toContain(
			'import yard2 from "./yards/overflow.deploy.js"',
		);
		expect(composed.source).toContain("yards: [yard1, yard2]");
		expect(composed.source).not.toContain("yard3");
	});

	it("requires a registered module for every target in the provision plan", () => {
		expect(() =>
			composePoolDeploySource({
				provision: [{ target: { id: "unknown" } }],
				yards: [],
			}),
		).toThrow(/No Yard module registered/u);
		expect(
			composePoolDeploySource({ provision: [], yards: [] }).source,
		).toContain("Select a Yard");
	});

	it("prerenders yards-deploy.json for the console", async () => {
		const response = await GET({} as never);
		type DeployRow = { targetId: string };
		const body = (await response.json()) as DeployRow[];
		expect(response.headers.get("content-type")).toContain("application/json");
		expect(body.map((entry) => entry.targetId)).toEqual(
			expect.arrayContaining([
				"browser-wasm",
				"cloudflare",
				"netlify",
				"lakebed",
			]),
		);
	});
});
