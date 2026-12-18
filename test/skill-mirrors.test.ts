import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, test } from "vitest";

import {
	checkSkillLinks,
	linkTarget,
} from "../scripts/agent/check-skill-mirrors.js";

async function workspace(skills: string[]): Promise<string> {
	const root = await mkdtemp(path.join(tmpdir(), "mirror-gate-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root, ".claude/skills"), { recursive: true });
	for (const skill of skills) {
		await mkdir(path.join(root, ".agents/skills", skill), { recursive: true });
		await writeFile(
			path.join(root, ".agents/skills", skill, "SKILL.md"),
			"x\n",
		);
	}
	return root;
}

const link = (root: string, skill: string, target = linkTarget(skill)) =>
	symlink(target, path.join(root, ".claude/skills", skill), "dir");

test("skill-mirror gate: .claude/skills entries that link to .agents/skills pass", async () => {
	const root = await workspace(["repo", "sdlc", "agents-only"]);
	await link(root, "repo");
	await link(root, "sdlc");
	assert.deepEqual(checkSkillLinks(root), []);
});

test("skill-mirror gate: a copied, misdirected or dangling entry fails", async () => {
	const root = await workspace(["repo", "sdlc", "other"]);
	await link(root, "repo");
	await link(root, "sdlc", linkTarget("other"));
	await mkdir(path.join(root, ".claude/skills/other"));
	await link(root, "gone");
	const problems = checkSkillLinks(root);
	assert.ok(problems.some((p) => p.includes("sdlc points to")));
	assert.ok(problems.some((p) => p.includes("other is a copy")));
	assert.ok(problems.some((p) => p.includes("missing .agents/skills/gone")));
});

test("skill-mirror gate: vendored skills stay real directories and required skills must exist", async () => {
	const root = await workspace(["impeccable"]);
	await mkdir(path.join(root, ".claude/skills/impeccable"));
	const problems = checkSkillLinks(root);
	assert.ok(!problems.some((p) => p.includes("impeccable")));
	assert.ok(problems.some((p) => p.includes('"repo" is missing from .agents')));
	assert.ok(problems.some((p) => p.includes('"sdlc" is missing from .claude')));
});
