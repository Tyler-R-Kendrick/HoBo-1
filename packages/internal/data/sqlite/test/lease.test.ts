import { linkSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withSqliteLease } from "../src/index.js";
import { tempDir } from "./support.js";

it("serializes a local operation until fulfillment or rejection and fails closed on aliases", async ({
	onTestFinished,
}) => {
	const { dir, remove } = tempDir("lease-");
	onTestFinished(remove);
	const key = join(dir, "upgrade.lease.sqlite");
	const unrelated = join(dir, "backup.lease.sqlite");
	const alias = join(dir, "other.lease.sqlite");
	let calls = 0;
	const effect = async () => ++calls;
	await expect(withSqliteLease(":memory:", effect)).rejects.toThrow(
		"dedicated local",
	);
	await expect(
		withSqliteLease(join(dir, "app.sqlite"), effect),
	).rejects.toThrow("dedicated local");
	await expect(
		withSqliteLease(key, async () => {
			await expect(withSqliteLease(key, effect)).rejects.toThrow(
				"lease unavailable",
			);
			expect(await withSqliteLease(unrelated, effect)).toBe(1);
			throw new Error("interrupted");
		}),
	).rejects.toThrow("interrupted");
	expect(await withSqliteLease(key, effect)).toBe(2);
	linkSync(key, alias);
	await expect(withSqliteLease(key, effect)).rejects.toThrow("Inspect");
	await expect(withSqliteLease(alias, effect)).rejects.toThrow("Inspect");
	expect(calls).toBe(2);
});
