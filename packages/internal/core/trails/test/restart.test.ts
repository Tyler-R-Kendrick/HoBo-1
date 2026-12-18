import { spawnSync } from "node:child_process";
import { generateKeySync } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withSqliteLease } from "@hobo/data-sqlite";
import { expect, it } from "vitest";
import {
	controllerUpdateDigest,
	reconcileController,
} from "../src/recovery/controller.js";
import { scheduledBackups } from "../src/recovery/snapshot.js";
import { UPGRADE_DRY_RUN_FIXTURES } from "../src/upgrade-preflight.js";

function interrupt(mode: string, root: string) {
	const top = new URL("../../../../../", import.meta.url);
	const child = spawnSync(
		process.execPath,
		[
			"--import",
			new URL("scripts/lib/ts-loader.mts", top).href,
			"--import",
			new URL("test/setup/install-sqlite-provider.ts", top).href,
			fileURLToPath(
				new URL("./support/recovery-interrupt.mts", import.meta.url),
			),
			mode,
			root,
		],
		{ encoding: "utf8", timeout: 30000 },
	);
	expect(child.status, child.stderr).toBe(73);
}

it("reacquires a controller lease after process exit between switching and recording the switch", async ({
	onTestFinished,
}) => {
	const root = mkdtempSync(join(tmpdir(), "controller-exit-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	interrupt("controller", root);
	const input = {
		request: UPGRADE_DRY_RUN_FIXTURES.cleanUpgrade,
		fromSchema: "a",
		toSchema: "b",
		artifact: "release-b",
		oldControllerReadsTarget: false,
	};
	const result = await reconcileController(
		root,
		input,
		controllerUpdateDigest(input),
		{
			lease: withSqliteLease,
			async observe() {
				return {
					version: readFileSync(join(root, "version"), "utf8"),
					schema: readFileSync(join(root, "schema"), "utf8"),
					connected: true,
					automation: "running",
					schedules: "running",
				};
			},
			async migrateOnce() {
				throw new Error("Duplicate migration");
			},
			async switchOnce() {
				throw new Error("Duplicate switch");
			},
		},
	);
	expect(result.step).toBe("verified");
}, 40000);

it("preserves the last verified point and discards interrupted verification before rescheduling", async ({
	onTestFinished,
}) => {
	const root = mkdtempSync(join(tmpdir(), "backup-exit-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const key = generateKeySync("aes", { length: 256 });
	const vault = join(root, "vault"),
		scratch = join(root, "scratch");
	let clock = 1;
	const schedule = scheduledBackups(
		{
			vault,
			scratch,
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
			now: () => clock,
			resolve: async () => key,
			verify: async (path) =>
				readFileSync(join(path, "db"), "utf8") === "verified",
		},
	);
	const capture = async () => [{ path: "db", bytes: Buffer.from("verified") }];
	await schedule.tick(capture);
	interrupt("backup", root);
	expect(schedule.inventory().map((row) => row.point)).toEqual([1]);
	expect(readdirSync(vault).some((name) => name.endsWith(".pending"))).toBe(
		true,
	);
	const stage = readdirSync(scratch).find((name) =>
		name.startsWith(".scheduled-"),
	);
	if (!stage) throw new Error("Missing interrupted drill");
	const unrelated = join(scratch, stage, "operator-note");
	writeFileSync(unrelated, "manual inspection");
	await expect(schedule.tick(capture)).rejects.toThrow(
		"Inspect unexpected files",
	);
	expect(readFileSync(unrelated, "utf8")).toBe("manual inspection");
	expect(schedule.inventory().map((row) => row.point)).toEqual([1]);
	rmSync(unrelated);
	clock = 2;
	expect((await schedule.drill(1)).rpoMet).toBe(true);
	await schedule.tick(capture);
	expect(schedule.inventory().map((row) => row.point)).toEqual([2]);
	expect(readdirSync(vault).some((name) => name.endsWith(".pending"))).toBe(
		false,
	);
	expect(readdirSync(scratch)).toEqual([]);
}, 40000);
