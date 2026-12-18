import { describe, expect, it } from "vitest";
import { changedComposeResources, planCompose } from "../src/release/index.js";
import {
	composeAuthority,
	composeSource,
	releaseImage,
} from "./support/compose-app.js";

describe("Compose placement", () => {
	it("uses the placement registry and preserves durable identity across a rolling image change", () => {
		const source = composeSource();
		const before = planCompose(JSON.stringify(source), composeAuthority);
		const { web, database, worker } = source.services;
		const reordered = planCompose(
			JSON.stringify({ ...source, services: { database, worker, web } }),
			composeAuthority,
		);
		expect(reordered.planHash).toBe(before.planHash);
		expect(before.plan.dependencyOrder).toEqual([
			"store_files",
			"database",
			"web",
			"worker",
		]);
		expect(before.plan.resources).toHaveLength(4);
		expect(before.plan.resources.every((r) => r.provider === "self")).toBe(
			true,
		);
		expect(before.plan.resources.find((r) => r.name === "web")).toMatchObject({
			deps: ["database"],
			realizationParameters: {
				release: {
					role: "web",
					route: { target: 80, published: 8080 },
					dependencies: [{ name: "database", condition: "service_healthy" }],
					locators: ["owner://STORAGE"],
				},
			},
		});
		web.image = releaseImage("web", "b");
		expect(
			changedComposeResources(
				before,
				planCompose(JSON.stringify(source), composeAuthority),
			),
		).toEqual(["web"]);
	});
	it("rejects provider, storage and role uncertainty before executing anything", () => {
		const raw = JSON.stringify(composeSource());
		expect(() =>
			planCompose(raw, { ...composeAuthority, acceptsVolume: () => false }),
		).toThrow("volumes.files");
		const uncertain = () =>
			planCompose(raw, {
				...composeAuthority,
				acceptsVolume: () => {
					throw new Error("canary");
				},
			});
		expect(uncertain).toThrow("volumes.files");
		expect(uncertain).not.toThrow("canary");
		expect(() =>
			planCompose(raw, {
				...composeAuthority,
				registry: { ...composeAuthority.registry, definitions: () => [] },
			}),
		).toThrow(/plan rejected/);
		expect(() =>
			planCompose(raw, { ...composeAuthority, roleFor: () => "database" }),
		).toThrow(/services.web.ports/);
	});
	it("exhausts the 64 directed graphs on three services and checks the topological witness or refusal", () => {
		const vertices = ["web", "database", "worker"];
		const edges = vertices.flatMap((a) =>
			vertices.filter((b) => b !== a).map((b) => [a, b]),
		);
		let accepted = 0;
		for (let mask = 0; mask < 64; mask++) {
			const src = composeSource();
			const selected = edges.filter((_, bit) => mask & (1 << bit));
			const services = Object.fromEntries(
				Object.entries(src.services).map(([k, v]) => [
					k,
					{
						...v,
						depends_on: selected.filter(([a]) => k === a).map(([, b]) => b),
					},
				]),
			);
			try {
				const order = planCompose(
					JSON.stringify({ ...src, services }),
					composeAuthority,
				).plan.dependencyOrder;
				for (const [a, b] of selected)
					expect(order.indexOf(b)).toBeLessThan(order.indexOf(a));
				accepted++;
			} catch (error) {
				expect(error).toBeInstanceOf(TypeError);
				expect(String(error)).toMatch(/cycle/);
			}
		}
		expect(accepted).toBe(25);
	});
	it("refuses unsafe directives with field paths without echoing values", () => {
		const src = composeSource();
		for (const [field, value] of Object.entries({
			privileged: true,
			command: "canary",
			image: "${CANARY}",
			volumes: ["/host:/data"],
			ports: ["127.0.0.1:80:80"],
			depends_on: ["unknown"],
			environment: { key: "canary" },
		})) {
			const raw = JSON.stringify({
				...src,
				services: {
					...src.services,
					web: { ...src.services.web, [field]: value },
				},
			});
			const attempt = () => planCompose(raw, composeAuthority);
			expect(attempt).toThrow("services.web." + field);
			expect(attempt).not.toThrow(/canary/i);
		}
	});
});
