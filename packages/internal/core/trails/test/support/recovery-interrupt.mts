import { generateKeySync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { withSqliteLease } from "@hobo/data-sqlite";
import {
	controllerUpdateDigest,
	reconcileController,
} from "../../src/recovery/controller.js";
import { scheduledBackups } from "../../src/recovery/snapshot.js";
import { UPGRADE_DRY_RUN_FIXTURES } from "../../src/upgrade-preflight.js";

const [operation, root] = process.argv.slice(2);
if (!root) throw new Error("Missing disposable root");
if (operation === "controller") {
	const input = {
		request: UPGRADE_DRY_RUN_FIXTURES.cleanUpgrade,
		fromSchema: "a",
		toSchema: "b",
		artifact: "release-b",
		oldControllerReadsTarget: false,
	};
	let schema = "a";
	await reconcileController(root, input, controllerUpdateDigest(input), {
		lease: withSqliteLease,
		async observe() {
			return {
				version: "1.0.0",
				schema,
				connected: true,
				automation: "running",
				schedules: "running",
			};
		},
		async migrateOnce() {
			schema = "b";
			writeFileSync(join(root, "schema"), schema, { flag: "wx" });
		},
		async switchOnce(_token, _before, version) {
			writeFileSync(join(root, "version"), version, { flag: "wx" });
			process.exit(73);
		},
	});
}
if (operation === "backup") {
	const key = generateKeySync("aes", { length: 256 });
	const schedule = scheduledBackups(
		{
			vault: join(root, "vault"),
			scratch: join(root, "scratch"),
			app: "demo",
			keyRef: "owner://demo",
			startsAt: 1,
			intervalMs: 1,
			retain: 1,
			rpoMs: 10,
			rtoMs: 10,
		},
		{
			lease: withSqliteLease,
			now: () => 2,
			resolve: async () => key,
			verify: async () => process.exit(73),
		},
	);
	await schedule.tick(async () => [
		{ path: "db", bytes: Buffer.from("interrupted") },
	]);
}
throw new Error("Expected process exit during recovery");
