import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path: string) => readFileSync(path, "utf8").replace(/\s+/gu, " ");
const root = read("AGENTS.md");
const skill = read(".agents/skills/sdlc/SKILL.md");

test("both harnesses receive the same SDLC instructions", () => {
	assert.equal(read(".claude/skills/sdlc/SKILL.md"), skill);
});

for (const [name, text] of [
	["root", root],
	["coordinator", skill],
] as const) {
	test(
		name + " allows self-review and merges only within the assignment",
		() => {
			assert.match(
				text,
				/standing permission to review its own work and merge each assigned PR without asking again/u,
			);
			assert.match(
				text,
				/resolve actionable feedback, and wait for all required checks and independent approvals/u,
			);
			assert.match(
				text,
				/Land green stacks as one unit with `pnpm run stack:land -- --apply` unless the user asks to hold them/u,
			);
			assert.doesNotMatch(
				text,
				/Do not merge or deploy unless|--finish` authorizes landing/iu,
			);
		},
	);
	test(name + " keeps live actions separate from merge permission", () => {
		assert.match(
			text,
			/deployment, publication, (?:and|or) live trials\b.{0,50}separate authorization/iu,
		);
	});
}

test("finish resumes the same process and adds no permission", () => {
	assert.match(
		skill,
		/--finish` resumes delivery .*?same standing permission\. The flag is optional/u,
	);
});

test("the existing CI repair exception only covers the repair itself", () => {
	assert.match(skill, /All required checks and release jobs must pass\./u);
	assert.match(
		skill,
		/solely repairs a broken merge queue or runners that cannot validate the repair itself, follow the existing repair rule in `AGENTS\.md`/u,
	);
	assert.match(
		skill,
		/No other PR may bypass checks for billing, quota, runner, or other failures/u,
	);
});
