import { existsSync, readdirSync, readlinkSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const repoRoot = path.resolve(import.meta.dirname, "..", "..");
const REQUIRED_SKILLS = ["repo", "sdlc"];

export const VENDORED_SKILLS = new Set(["impeccable"]);

export function linkTarget(skill: string): string {
	return path.posix.join("..", "..", ".agents", "skills", skill);
}

function readEntries(root: string, tree: string) {
	const dir = path.join(root, tree, "skills");
	return existsSync(dir)
		? readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
				a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
			)
		: [];
}

export function checkSkillLinks(root = repoRoot): string[] {
	const problems: string[] = [];
	const agents = new Set(readEntries(root, ".agents").map((e) => e.name));
	const claudeEntries = readEntries(root, ".claude");
	const claudeNames = new Set(claudeEntries.map((e) => e.name));
	for (const entry of claudeEntries) {
		const skill = entry.name;
		if (VENDORED_SKILLS.has(skill)) continue;
		const link = path.join(root, ".claude/skills", skill);
		const where = `.claude/skills/${skill}`;
		if (!entry.isSymbolicLink()) {
			problems.push(
				`${where} is a copy; replace it with a symlink to ${linkTarget(skill)}`,
			);
			continue;
		}
		const target = readlinkSync(link);
		if (target !== linkTarget(skill))
			problems.push(`${where} points to ${target}, not ${linkTarget(skill)}`);
		else if (!agents.has(skill))
			problems.push(`${where} points to a missing .agents/skills/${skill}`);
	}
	for (const skill of REQUIRED_SKILLS) {
		if (!agents.has(skill))
			problems.push(`required skill "${skill}" is missing from .agents/skills`);
		if (!claudeNames.has(skill))
			problems.push(`required skill "${skill}" is missing from .claude/skills`);
	}
	return problems;
}

function main() {
	const problems = checkSkillLinks();
	if (problems.length > 0) {
		console.error("skill-mirror gate failed:");
		for (const problem of problems) console.error(`  - ${problem}`);
		console.error(
			"\nEdit the skill under .agents/skills and link it from .claude/skills:\n  ln -s ../../.agents/skills/<name> .claude/skills/<name>",
		);
		process.exit(1);
	}
	console.log(
		"skill mirrors OK: every .claude/skills entry links to .agents/skills.",
	);
}

const invokedDirectly =
	process.argv[1] &&
	path.resolve(process.argv[1]) === path.resolve(import.meta.filename);
if (invokedDirectly) main();
