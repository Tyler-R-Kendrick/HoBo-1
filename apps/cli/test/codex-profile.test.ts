import { chmod, link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createCodexRunner } from "../src/codex-runner.js";

it("refuses profile overrides, shared credential files and excess input before starting Codex", async () => {
	const profile = await mkdtemp(join(tmpdir(), "hobo-profile-test-"));
	try {
		const run = (prompt = "fixture") =>
			createCodexRunner(
				{
					profile,
					executable: join(profile, "absent"),
					grant: {
						identity: undefined,
						verify: async () => {
							throw Error("unreachable");
						},
					},
				},
				"policy",
			).run({ prompt, signal: AbortSignal.timeout(5000) });
		for (const name of [
			"config.toml",
			"hooks.json",
			"AGENTS.md",
			"AGENTS.override.md",
			"mcp.json",
		]) {
			const path = join(profile, name);
			await writeFile(path, "fixture");
			await expect(run()).rejects.toThrow("without configuration");
			await rm(path);
		}
		const auth = join(profile, "auth.json");
		await symlink("absent", auth);
		await expect(run()).rejects.toThrow("without configuration");
		await rm(auth);
		await writeFile(auth, "fixture");
		await chmod(auth, 0o644);
		await expect(run()).rejects.toThrow("private credential");
		await chmod(auth, 0o600);
		await link(auth, join(profile, "alias"));
		await expect(run()).rejects.toThrow("private credential");
		await rm(auth);
		await expect(run("🧪".repeat(33000))).rejects.toThrow("input exceeds");
	} finally {
		await rm(profile, { recursive: true, force: true });
	}
});
