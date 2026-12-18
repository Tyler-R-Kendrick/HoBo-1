import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import hello, { runtime } from "../apps/hello-world/app.js";
import helloMeta from "../apps/hello-world/meta.json" with { type: "json" };
import * as notes from "../apps/quick-notes/app.js";
import * as tally from "../apps/tally/app.js";
import todosMeta from "../apps/todo-api/meta.json" with { type: "json" };
import * as waitlist from "../apps/waitlist/app.js";

const TYPESCRIPT_LOADER = fileURLToPath(
	new URL("../../../scripts/lib/ts-loader.mts", import.meta.url),
);

describe("try-site app definitions", () => {
	it("binds each trial web entrypoint to its actual runtime resource", () => {
		for (const { default: app, runtime } of [notes, tally, waitlist]) {
			for (const [name, { kind }] of Object.entries(runtime.resources)) {
				expect(app.resources[name]?.kind).toBe(kind);
				expect(app.resources.web?.dependsOn).toContain(kind);
				expect(app.requirements.require).toEqual(["http", kind]);
				expect(app.resources[name]?.declaredAllow).toEqual(
					kind === "queue" ? ["enqueue", "dequeue"] : ["get", "set"],
				);
			}
		}
	});

	it("binds hello-world as minimal b.web() with runtime + handlers", async () => {
		const root = fileURLToPath(new URL("../apps/hello-world", import.meta.url));
		const appSource = await readFile(path.join(root, "app.ts"), "utf8");
		const handlers = await readFile(path.join(root, "handlers.txt"), "utf8");
		expect(appSource).toContain("b.web()");
		expect(appSource).not.toContain("@trainable");
		expect(appSource).toContain("export const runtime");
		expect(handlers).toContain("Hello World!");
		expect(helloMeta.entry).toBe("app.ts");
		expect(hello.resources.web?.kind).toBe("web");
		expect(hello.requirements.require).toEqual(["http"]);
		expect(hello.requirements.runtimes).toEqual([]);
		expect(runtime.routes.map(({ action }) => action)).toEqual([
			"health",
			"greet",
		]);
	});

	it("binds todo-api trainable Todos to b.web with kv", async () => {
		const root = fileURLToPath(new URL("../apps/todo-api", import.meta.url));
		const appSource = await readFile(path.join(root, "app.ts"), "utf8");
		const app = pathToFileURL(path.join(root, "app.ts")).href;
		const loaded = spawnSync(
			process.execPath,
			[
				"--import",
				TYPESCRIPT_LOADER,
				"--input-type=module",
				"--eval",
				[
					`const { default: todos } = await import(${JSON.stringify(app)});`,
					'const makeWeb = todos.entrypoint("web");',
					"const instance = makeWeb();",
					"process.stdout.write(JSON.stringify({",
					"  web: todos.resources.web?.kind,",
					"  todos: todos.resources.todos?.kind,",
					"  require: todos.requirements.require,",
					"  runtimes: todos.requirements.runtimes,",
					"  entrypoint: Object.prototype.toString.call(makeWeb),",
					"  list: instance.list(),",
					'  created: instance.create("ship it").text,',
					'  toggled: instance.toggle("1").id,',
					"}));",
				].join("\n"),
			],
			{ encoding: "utf8" },
		);
		expect(loaded.stderr).toBe("");
		const todos = JSON.parse(loaded.stdout);
		expect(appSource).toContain("@trainable");
		expect(appSource).toContain("b.web(Todos)");
		expect(appSource).not.toContain("export const runtime");
		expect(todosMeta.entry).toBe("app.ts");
		expect(todos.web).toBe("web");
		expect(todos.todos).toBe("kv");
		expect(todos.require).toEqual(expect.arrayContaining(["http", "kv"]));
		expect(todos.runtimes).toEqual([]);
		expect(todos.entrypoint).toBe("[object Function]");
		expect(todos.list).toEqual({ items: [] });
		expect(todos.created).toBe("ship it");
		expect(todos.toggled).toBe("1");
	});
});
