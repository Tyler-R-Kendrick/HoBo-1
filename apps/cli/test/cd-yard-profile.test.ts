import {
	chmod,
	link,
	mkdtemp,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	readControllerRegistration,
	readYardRecord,
	yardRecordPath,
} from "../src/cd-yard-profile.js";

let home: string;
beforeEach(async () => {
	home = await realpath(await mkdtemp(join(tmpdir(), "yard-profile-")));
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

it("accepts only a missing file as a fresh home and keeps explicit controllers independent", async () => {
	expect(await readYardRecord(home)).toEqual({ v: 1, sequence: 0 });
	const path = yardRecordPath(home);
	for (const invalid of [
		"",
		"{",
		JSON.stringify({ v: 1, sequence: 0 }),
		JSON.stringify({ v: 1, sequence: 1 }),
	]) {
		await writeFile(path, invalid, { mode: 0o600 });
		await expect(readYardRecord(home)).rejects.toThrow();
	}
	const explicit = { v: 1, tenant: "shop" };
	expect(
		await readControllerRegistration(home, "shop", JSON.stringify(explicit)),
	).toEqual(explicit);
});

it.runIf(process.platform !== "win32")(
	"rejects shared directories and linked enrollment records",
	async () => {
		await chmod(home, 0o770);
		await expect(readYardRecord(home)).rejects.toThrow();
		await chmod(home, 0o700);
		const other = join(home, "other");
		const path = yardRecordPath(home);
		await writeFile(other, "{}", { mode: 0o600 });
		await symlink(other, path);
		await expect(readYardRecord(home)).rejects.toThrow();
		await rm(path);
		await link(other, path);
		await expect(readYardRecord(home)).rejects.toThrow(
			"Invalid CD release input",
		);
	},
);
