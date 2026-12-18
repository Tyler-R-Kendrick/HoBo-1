import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const previous = process.env.ALCHEMY_HOME;
const profile = mkdtempSync(join(tmpdir(), "hobo-alchemy-test-profile-"));
process.env.ALCHEMY_HOME = profile;

afterAll(async () => {
	if (previous === undefined) delete process.env.ALCHEMY_HOME;
	else process.env.ALCHEMY_HOME = previous;
	await rm(profile, { recursive: true, force: true });
});
