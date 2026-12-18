import { generateKeySync } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import { withSqliteLease } from "@hobo/data-sqlite";
import { expect, it } from "vitest";
import { localMoveAuthority } from "../src/recovery/cutover.js";
import { directory } from "../src/recovery/files.js";
import { scheduledBackups } from "../src/recovery/snapshot.js";

const capture = async () => [
	{ path: "state/one", bytes: Buffer.from("local snapshot") },
];

function fixture(cleanup: (action: () => void) => void) {
	const home = mkdtempSync(join(tmpdir(), "recovery-private-"));
	cleanup(() => rmSync(home, { recursive: true, force: true }));
	const vault = join(home, "vault"),
		scratch = join(home, "scratch");
	const key = generateKeySync("aes", { length: 256 });
	let clock = 100;
	const spec = {
		app: "private",
		keyRef: "owner://KEY",
		startsAt: 100,
		intervalMs: 10,
		retain: 1,
		rpoMs: 5,
		rtoMs: 5,
		scratch,
		vault,
	};
	const access = {
		lease: withSqliteLease,
		verify: async () => true,
		now: () => clock,
		resolve: async () => key,
	};
	return {
		home,
		vault,
		scratch,
		spec,
		access,
		set: (time: number) => {
			clock = time;
		},
	};
}

it("does not leave plaintext when the clock fails after verification", async ({
	onTestFinished,
}) => {
	const { spec, scratch, access, set } = fixture(onTestFinished);
	await scheduledBackups(spec, access).tick(capture);
	for (const late of [
		99,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		set(100);
		const scheduled = scheduledBackups(spec, {
			...access,
			verify: async () => {
				set(late);
				return true;
			},
		});
		await expect(scheduled.restore(100)).rejects.toThrow("clock");
		expect(readdirSync(scratch)).toEqual([]);
		expect(scheduled.inventory().map((r) => r.point)).toEqual([100]);
	}
});

it("pins the selected restore point during key resolution and releases it on completion", async ({
	onTestFinished,
}) => {
	const { spec, access, set } = fixture(onTestFinished);
	const writer = scheduledBackups(spec, access);
	await writer.tick(capture);
	set(110);
	const reader = scheduledBackups(spec, {
		...access,
		resolve: async () => {
			await expect(writer.tick(capture)).rejects.toThrow("lease unavailable");
			return access.resolve();
		},
	});
	expect(await reader.open(100)).toEqual(await capture());
	await writer.tick(capture);
	expect(writer.inventory().map((r) => r.point)).toEqual([110]);
});

it("refuses overlapping roots including aliases before publishing or opening a writer", ({
	onTestFinished,
}) => {
	const { home, vault, scratch, spec, access } = fixture(onTestFinished);
	const root = parse(home).root;
	expect(() => directory(root)).toThrow();
	expect(() =>
		scheduledBackups({ ...spec, scratch: vault + sep }, access),
	).toThrow();
	expect(() => localMoveAuthority(vault, root, scratch)).toThrow();
	expect(() => localMoveAuthority(vault, home, scratch)).toThrow();
	expect(() => localMoveAuthority(vault, `${home}${sep}..`, scratch)).toThrow();
	const alias = join(home, "alias");
	symlinkSync(vault, alias, "dir");
	expect(() => directory(join(alias, "never-created"))).toThrow();
	expect(existsSync(join(vault, "never-created"))).toBe(false);
});
