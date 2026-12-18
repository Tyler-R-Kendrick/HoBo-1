import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const WORD = String.raw`\p{L}\p{N}_`;
export const SPACE = String.raw`\t\n\v\f\r \x1c-\x1f\x85\xa0  -     　`;
const SPACE_CHARACTERS = new RegExp(`[${SPACE}]`, "u");

export const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
export const DEFERRED = new RegExp(
	String.raw`(?:\[(?:TODO|FIXME|TBD|HACK|XXX)\b|^\s*(?:#{1,6}\s*)?` +
		String.raw`(?:TODO|FIXME|TBD|HACK|XXX)(?:\s*[:\-]|\s*$|\s+(?:implement|complete|fill|add|replace|fix|write)\b))`
			.replaceAll(
				String.raw`\b`,
				`(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`,
			)
			.replaceAll(String.raw`\s`, `[${SPACE}]`)
			.replaceAll("^", String.raw`(?<![^\n])`)
			.replaceAll("$", String.raw`(?![^\n])`),
	"iu",
);

export class SkillError extends Error {}

export function pythonStrip(
	text: string,
	characters?: string,
	side: "both" | "left" | "right" = "both",
): string {
	const strip = (char: string) =>
		characters === undefined
			? SPACE_CHARACTERS.test(char)
			: characters.includes(char);
	let start = 0;
	let end = text.length;
	if (side !== "right")
		while (start < end && strip(text[start] ?? "")) start += 1;
	if (side !== "left")
		while (end > start && strip(text[end - 1] ?? "")) end -= 1;
	return text.slice(start, end);
}

export function codePoints(text: string): number {
	return [...text].length;
}

export function readPythonText(file: string): string {
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
		.decode(readFileSync(file))
		.replaceAll(/\r\n?/gu, "\n");
}

export function pathName(file: string): string {
	return (
		file
			.split(process.platform === "win32" ? /[\\/]/u : /\//u)
			.filter((part) => part && part !== ".")
			.at(-1) ?? ""
	);
}

function resolvePath(file: string): string {
	const absolute = path.resolve(file);
	const missing: string[] = [];
	let existing = absolute;
	for (;;) {
		try {
			return path.join(realpathSync(existing), ...missing.reverse());
		} catch {
			const parent = path.dirname(existing);
			if (parent === existing) return absolute;
			missing.push(path.basename(existing));
			existing = parent;
		}
	}
}

export function createSkill(
	name: string,
	destination: string,
	rawDescription: string,
	rawInstructions: string,
): string {
	if (!NAME.test(name) || codePoints(name) > 64)
		throw new SkillError(
			"skill name must be hyphen-case and at most 64 characters",
		);
	const description = pythonStrip(rawDescription);
	const instructions = pythonStrip(rawInstructions);
	if (
		!description ||
		codePoints(description) > 1024 ||
		description.includes("\n") ||
		description.includes("\r")
	)
		throw new SkillError(
			"description must be a single nonempty line of at most 1024 characters",
		);
	if (description.includes("<") || description.includes(">"))
		throw new SkillError("description cannot contain angle brackets");
	if (
		!instructions ||
		DEFERRED.test(description) ||
		DEFERRED.test(instructions)
	)
		throw new SkillError("complete instructions and description are required");
	const directory = path.join(resolvePath(destination), name);
	if (existsSync(directory))
		throw new SkillError("skill directory already exists");
	const title = name
		.split("-")
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
	const content = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n# ${title}\n\nFollow the repository rules in \`AGENTS.md\`.\n\n${instructions}\n`;
	mkdirSync(path.dirname(directory), { recursive: true });
	mkdirSync(directory);
	const target = path.join(directory, "SKILL.md");
	try {
		writeFileSync(target, content, "utf8");
	} catch (error) {
		try {
			unlinkSync(target);
		} catch {}
		rmdirSync(directory);
		throw error;
	}
	return directory;
}

const USAGE =
	"usage: init-skill.mts [-h] --path PATH --description DESCRIPTION --instructions-file INSTRUCTIONS_FILE name";

export function main(argv: readonly string[]): number {
	let values: Record<string, string | boolean | undefined>;
	let positionals: string[];
	try {
		({ values, positionals } = parseArgs({
			args: [...argv],
			allowPositionals: true,
			options: {
				path: { type: "string" },
				description: { type: "string" },
				"instructions-file": { type: "string" },
				help: { type: "boolean", short: "h" },
			},
		}));
	} catch (error) {
		process.stderr.write(
			`${USAGE}\ninit-skill.mts: error: ${error instanceof Error ? error.message : "invalid arguments"}\n`,
		);
		return 2;
	}
	if (values.help) {
		process.stdout.write(`${USAGE}\n\nCreate a complete repository skill\n`);
		return 0;
	}
	const missing = [
		values.path === undefined ? "--path" : "",
		values.description === undefined ? "--description" : "",
		values["instructions-file"] === undefined ? "--instructions-file" : "",
	].filter(Boolean);
	if (positionals.length !== 1 || missing.length > 0) {
		const problem =
			positionals.length > 1
				? `unrecognized arguments: ${positionals.slice(1).join(" ")}`
				: `the following arguments are required: ${[positionals.length === 0 ? "name" : "", ...missing].filter(Boolean).join(", ")}`;
		process.stderr.write(`${USAGE}\ninit-skill.mts: error: ${problem}\n`);
		return 2;
	}
	try {
		const instructions = readPythonText(String(values["instructions-file"]));
		const directory = createSkill(
			positionals[0] ?? "",
			String(values.path),
			String(values.description),
			instructions,
		);
		process.stdout.write(`Created ${directory}\n`);
		return 0;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		process.stderr.write(`Cannot create skill: ${error.message}\n`);
		return 1;
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
	process.exitCode = main(process.argv.slice(2));
