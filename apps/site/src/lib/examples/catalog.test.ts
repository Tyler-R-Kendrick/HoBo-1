import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { loadExamplesCatalog, validateExampleDefinitions } from "./catalog.js";
import { parseExamplesCatalog } from "./catalog-contract.js";

describe("Examples catalog", () => {
	it("loads the two try-site examples from their repository folders", async () => {
		const catalog = await loadExamplesCatalog();

		expect(catalog.map((example) => example.id)).toEqual([
			"hello-world",
			"todo-api",
		]);
		expect(catalog[0]).toMatchObject({
			entry: "app.ts",
			sourcePath: "examples/try-site/apps/hello-world/app.ts",
			ui: "hello",
		});
		expect(catalog[0]?.source).toContain("bindle(");
		expect(catalog[0]?.source).toContain("b.web()");
		expect(catalog[0]?.source).not.toContain("@trainable");
		expect(catalog[0]?.source).toContain("export const runtime");
		expect(catalog[0]?.source).not.toContain("handlers.txt");
		expect(catalog[0]?.handlersSource).toContain("greet");
		expect(catalog[0]?.handlersSource).toContain("Hello World!");
		expect(catalog[0]?.runtime).toMatchObject({
			schemaVersion: "hobo.try-runtime/v1",
			resources: {},
		});
		expect(catalog[0]?.runtime.routes).toEqual([
			{ method: "GET", path: "/health", action: "health" },
			{ method: "POST", path: "/api/greet", action: "greet" },
		]);
		const todos = catalog.find(({ id }) => id === "todo-api");
		expect(todos?.source).toContain("@trainable");
		expect(todos?.source).toContain("b.web(Todos)");
		expect(todos?.source).not.toContain("export const runtime");
		expect(todos?.handlersSource).toBe("");
		expect(todos?.runtime.resources).toEqual({
			todos: { kind: "kv", initial: [] },
		});
		expect(todos?.runtime.routes).toEqual([
			{ method: "GET", path: "/health", action: "health" },
			{ method: "GET", path: "/api/todos", action: "list", resource: "todos" },
			{
				method: "POST",
				path: "/api/todos",
				action: "create",
				resource: "todos",
			},
			{
				method: "PATCH",
				path: "/api/todos/:id",
				action: "toggle",
				resource: "todos",
			},
		]);
	}, 60_000);

	it("validates public contribution metadata without evaluating application modules", async () => {
		const root = await mkdtemp(join(tmpdir(), "hobo-example-author-"));
		const apps = join(root, "examples", "try-site", "apps");
		const publicApp = join(apps, "example");
		const privateApp = join(apps, "private");
		try {
			await mkdir(publicApp, { recursive: true });
			await mkdir(privateApp);
			await writeFile(
				join(privateApp, "meta.json"),
				JSON.stringify({ visibility: "private" }),
			);
			await writeFile(
				join(publicApp, "app.ts"),
				'throw new Error("Module ran");',
			);
			const meta = {
				id: "example",
				title: "Example",
				blurb: "A fixture",
				tags: [],
				needs: [],
				ui: "hello",
				entry: "app.ts",
				sourcePath: "examples/try-site/apps/example/app.ts",
			};
			const metadata = (extra = {}) =>
				writeFile(
					join(publicApp, "meta.json"),
					JSON.stringify({ ...meta, ...extra }),
				);
			const topology = (schemaVersion: string) =>
				writeFile(
					join(publicApp, "yard.json"),
					JSON.stringify({ schemaVersion, topology: {} }),
				);
			await metadata();
			await topology("hobo.try-example/v1");
			expect(await validateExampleDefinitions(root)).toEqual(["example"]);
			await metadata({ visibility: "directory", retired: true });
			expect(await validateExampleDefinitions(root)).toEqual([]);
			await metadata({ visibility: "directory" });
			expect(await validateExampleDefinitions(root)).toEqual(["example"]);
			await metadata({ verified: true });
			await expect(validateExampleDefinitions(root)).rejects.toThrow(
				/meta.verified/u,
			);
			await metadata({ id: "private" });
			await expect(validateExampleDefinitions(root)).rejects.toThrow(
				/meta.id/u,
			);
			await metadata();
			await topology("hobo.try-example/v100");
			await expect(validateExampleDefinitions(root)).rejects.toThrow(
				/yard.schemaVersion/u,
			);
			await topology("hobo.try-example/v1");
			expect(await validateExampleDefinitions(root)).toEqual(["example"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("fails closed when the browser catalog has a malformed nested contract", async () => {
		const catalog = JSON.parse(JSON.stringify(await loadExamplesCatalog()));
		expect(parseExamplesCatalog(catalog)).toHaveLength(2);
		catalog[0].runtime.routes[0].action = "execute-arbitrary-code";

		expect(() => parseExamplesCatalog(catalog)).toThrow(/action is invalid/);
	}, 60_000);

	it("keeps policy layers sparse and provider selection on individual Yards", async () => {
		const catalog = await loadExamplesCatalog();
		const hello = catalog.find(({ id }) => id === "hello-world");
		const todos = catalog.find(({ id }) => id === "todo-api");

		expect(hello?.appPolicy).toEqual({});
		expect(hello?.topology.allowedYardIds).toBeNull();
		expect(hello?.deploymentPolicy).toEqual({});
		expect(todos?.appPolicy).toEqual({});
		expect(todos?.topology.allowedYardIds).toBeNull();
		expect(
			new Set(hello?.topology.yards.map(({ providerId }) => providerId)).size,
		).toBe(hello?.topology.yards.length);
	}, 60_000);
});
