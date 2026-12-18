import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSqliteLease } from "@hobo/data-sqlite";
import { expect, it, onTestFinished } from "vitest";
import {
	type ControllerInstaller,
	controllerUpdateDigest,
	reconcileController,
} from "../src/recovery/controller.js";
import { UPGRADE_DRY_RUN_FIXTURES } from "../src/upgrade-preflight.js";

it.each(["before", "after", "migration"])(
	"recovers %s interruption without an implicit data restore",
	async (point) => {
		const root = mkdtempSync(join(tmpdir(), "controller-"));
		const app = createServer((_, res) => res.end("healthy"));
		onTestFinished(() => {
			app.close();
			rmSync(root, { recursive: true, force: true });
		});
		app.listen(0, "127.0.0.1");
		await once(app, "listening");
		const address = app.address();
		if (!(address instanceof Object)) throw new Error("Expected loopback");
		const url = new URL("http://127.0.0.1");
		url.port = String(address.port);
		const input = {
			request: UPGRADE_DRY_RUN_FIXTURES.cleanUpgrade,
			fromSchema: "a",
			toSchema: "b",
			artifact: "release-b",
			oldControllerReadsTarget: false,
		};
		let schema = "a",
			version = "1.0.0",
			connected = false,
			migrations = 0,
			switches = 0;
		const port: ControllerInstaller = {
			lease: withSqliteLease,
			async observe() {
				return {
					schema,
					version,
					connected,
					automation: "running",
					schedules: "running",
				};
			},
			async migrateOnce() {
				migrations++;
				schema = point === "migration" ? "incompatible" : "b";
				if (point === "migration") throw new Error("offline");
			},
			async switchOnce(_key, _from, to) {
				switches++;
				if (point === "before" && !connected) throw new Error("offline");
				version = to;
				if (point === "after" && !connected) throw new Error("offline");
			},
		};
		const run = (intent: "update" | "rollback" = "update") =>
			reconcileController(
				root,
				input,
				controllerUpdateDigest(input),
				port,
				intent,
			);
		const first = expect(run()).rejects.toThrow("offline");
		await expect(run("rollback")).rejects.toThrow("lease unavailable");
		await first;
		expect(await (await fetch(url)).text()).toBe("healthy");
		if (point === "after")
			expect(await run()).toMatchObject({
				step: "switched",
				automation: "unknown",
				schedules: "unknown",
			});
		connected = true;
		const expected = point === "migration" ? "restore-required" : "verified";
		expect((await run()).step).toBe(expected);
		expect((await run()).step).toBe(expected);
		expect((await run("rollback")).step).toBe("restore-required");
		expect(migrations).toBe(1);
		expect(switches).toBe(
			point === "migration" ? 0 : point === "before" ? 2 : 1,
		);
	},
);
