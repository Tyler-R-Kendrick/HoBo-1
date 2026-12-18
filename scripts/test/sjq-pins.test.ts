import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const root = join(import.meta.dirname, "../..");

function sjqPinLines(path: string): string {
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim().startsWith("sjq-"))
		.map((line) => line.trim())
		.join("\n");
}

describe("sjq release pins", () => {
	it("keeps install-sjq/pins.env aligned with .github/action-pins.env", () => {
		const actionPins = join(root, ".github/action-pins.env");
		const compositePins = join(root, ".github/actions/install-sjq/pins.env");
		assert.equal(sjqPinLines(compositePins), sjqPinLines(actionPins));
	});
});

describe("Git safety hook", () => {
	const hook = join(
		root,
		".agents/skills/git-guardrails-claude-code/scripts/block-dangerous-git.sh",
	);
	const input = (command: string) =>
		JSON.stringify({ tool_input: { command } });

	it("blocks dangerous commands and accepts inspected safe commands", () => {
		for (const [command, status] of [
			["git push --force", 2],
			["git status", 0],
		] as const) {
			const result = spawnSync("bash", [hook], {
				input: input(command),
				encoding: "utf8",
			});
			assert.equal(result.status, status, result.stderr);
		}
	});

	it("fails closed when the parser fails or the input has no command", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-sjq-hook-"));
		try {
			const fake = join(dir, "sjq");
			writeFileSync(fake, "#!/bin/sh\nexit 127\n");
			chmodSync(fake, 0o755);
			const unavailable = spawnSync("bash", [hook], {
				input: input("git push --force"),
				encoding: "utf8",
				env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
			});
			assert.equal(unavailable.status, 2);
			const invalid = spawnSync("bash", [hook], {
				input: "{}",
				encoding: "utf8",
			});
			assert.equal(invalid.status, 2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
