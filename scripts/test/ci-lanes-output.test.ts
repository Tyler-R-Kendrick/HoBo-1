import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";

describe("ci-lanes run output", () => {
	it("keeps a failed lane's whole log on a piped stdout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "lanes-out-"));
		writeFileSync(
			join(dir, "loud.json"),
			JSON.stringify({ id: "loud", events: ["pull_request"], needs: {} }),
		);
		writeFileSync(
			join(dir, "loud.sh"),
			'for i in $(seq 1 20000); do echo "line $i padding padding padding padding"; done\necho "the real failure"\nexit 1\n',
		);
		const child = spawn(
			process.execPath,
			[
				"--experimental-strip-types",
				"--no-warnings",
				"scripts/ci/ci-lanes.mts",
				"run",
				`--dir=${dir}`,
				"--lanes=loud",
				`--out=${join(dir, "out")}`,
			],
			{
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
			},
		);
		const chunks: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});
		const code = await new Promise<number | null>((resolve) =>
			child.on("close", resolve),
		);
		const out = Buffer.concat(chunks).toString("utf8");
		assert.equal(code, 1);
		assert.match(out, /the real failure\n/u);
		assert.match(out, /::error title=lane loud failed::/u);
	}, 60_000);
});
