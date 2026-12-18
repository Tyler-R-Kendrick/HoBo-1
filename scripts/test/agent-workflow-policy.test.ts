import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("agent setup preserves existing harness instructions and checked-in skills", () => {
	const directory = mkdtempSync(join(tmpdir(), "hobo-agent-setup-"));
	try {
		const scripts = join(directory, "scripts", "agent");
		const binaries = join(directory, "bin");
		mkdirSync(scripts, { recursive: true });
		mkdirSync(binaries);
		copyFileSync(
			resolve("scripts/agent/setup-tools.sh"),
			join(scripts, "setup-tools.sh"),
		);
		for (const name of [".github", ".windsurf", ".clinerules", ".opencode"])
			mkdirSync(join(directory, name));
		const instructions = join(directory, ".github", "copilot-instructions.md");
		writeFileSync(instructions, "preserve repository policy\n");
		for (const name of [".windsurf", ".clinerules", ".opencode"])
			writeFileSync(join(directory, name, "sentinel"), "keep\n");
		const log = join(directory, "npx.log");
		for (const name of [
			"tgrep",
			"rtk",
			"serena",
			"headroom",
			"gh",
			"pnpm",
			"mkdir",
			"npx",
		]) {
			const file = join(binaries, name);
			writeFileSync(
				file,
				name === "npx"
					? '#!/bin/sh\nprintf "%s\\n" "$*" >> "$TASK_AGENT_INSTALL_LOG"\n'
					: "#!/bin/sh\nexit 0\n",
			);
			chmodSync(file, 0o755);
		}
		const result = spawnSync(
			"bash",
			[
				join(scripts, "setup-tools.sh"),
				"--agent",
				"codex",
				"--no-gbrain",
				"--no-skillopt",
			],
			{
				cwd: directory,
				env: {
					...process.env,
					PATH: `${binaries}:/usr/bin:/bin`,
					TASK_AGENT_INSTALL_LOG: log,
				},
				encoding: "utf8",
				timeout: 15000,
			},
		);
		assert.equal(result.status, 0, result.stderr);
		assert.equal(
			readFileSync(instructions, "utf8"),
			"preserve repository policy\n",
		);
		for (const name of [".windsurf", ".clinerules", ".opencode"])
			assert.ok(existsSync(join(directory, name, "sentinel")));
		const calls = readFileSync(log, "utf8");
		assert.match(calls, /DietrichGebert\/ponytail/u);
		assert.doesNotMatch(calls, /mattpocock\/skills/u);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("agent guidance requires implementation instead of planning artifacts", () => {
	for (const harness of [".agents", ".claude"]) {
		const architecture = readFileSync(
			resolve(harness, "skills/improve-codebase-architecture/SKILL.md"),
			"utf8",
		);
		assert.match(architecture, /implement the requested refactor/u);
		assert.equal(
			existsSync(
				resolve(harness, "skills/improve-codebase-architecture/HTML-REPORT.md"),
			),
			false,
		);
	}
	for (const name of ["implementer", "reviewer"]) {
		const agent = readFileSync(resolve(`.claude/agents/${name}.md`), "utf8");
		assert.match(agent, /AGENTS\.md/u);
		assert.doesNotMatch(
			agent,
			/\.sdlc\/report\.json|never edit shared files/iu,
		);
	}
});

test("agent entry points preserve the application and hosting boundary", () => {
	for (const file of [
		"AGENTS.md",
		"CLAUDE.md",
		"GEMINI.md",
		".cursor/rules/repository-policy.mdc",
		".github/copilot-instructions.md",
		".claude/agents/implementer.md",
		".claude/agents/reviewer.md",
		".agents/skills/hobo-deploy/SKILL.md",
		".agents/skills/sdlc/SKILL.md",
		".agents/skills/repo/references/deploy.md",
	]) {
		const text = readFileSync(resolve(file), "utf8").replace(/\s+/gu, " ");
		assert.ok(text.includes("A Bindle is an application package."), file);
		assert.ok(
			text.includes(
				"A Yard represents a cloud hosting provider. Local hosting is the only exception.",
			),
			file,
		);
		assert.ok(text.includes("hobo up"), file);
		assert.ok(text.includes("hobo doctor"), file);
	}
});
