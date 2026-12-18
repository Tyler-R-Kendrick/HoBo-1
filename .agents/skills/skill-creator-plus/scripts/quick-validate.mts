import { statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
	codePoints,
	DEFERRED,
	NAME,
	pathName,
	pythonStrip,
	readPythonText,
	SPACE,
} from "./init-skill.mts";

type Scalar = string | number | boolean | null;
type Value = Scalar | Scalar[] | Mapping;
interface Mapping {
	entries: Map<string, Value>;
}
type Line = readonly [indent: number, content: string];

class FrontmatterError extends Error {}

const PLAIN_SCALAR_START_FORBIDDEN = "[]{}&*!|>%@`#,?-'\"";
const PLAIN_NULL = /^(?:~|null|Null|NULL)$/u;
const PLAIN_BOOLEAN = /^(?:true|True|TRUE|false|False|FALSE)$/u;
const PLAIN_INTEGER = /^[-+]?(?:0|[1-9][0-9]*|0o[0-7]+|0x[0-9a-fA-F]+)$/u;
const PLAIN_FLOAT =
	/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/u;
const LINE_BREAK = new RegExp(
	String.raw`\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]`,
	"u",
);
const BLOCK_DESCRIPTION = new RegExp(
	`(?<![^\\n])description:[${SPACE}]*[>|]-?[${SPACE}]*(?![^\\n])`,
	"u",
);

function parseScalar(value: string): Scalar {
	if (value.startsWith('"')) {
		let parsed: string;
		try {
			parsed = JSON.parse(value);
		} catch (error) {
			throw new FrontmatterError(
				error instanceof Error ? error.message : "invalid quoted value",
			);
		}
		return parsed;
	}
	if (value.startsWith("'")) {
		if (codePoints(value) < 2 || !value.endsWith("'"))
			throw new FrontmatterError("unterminated single-quoted value");
		const inner = value.slice(1, -1);
		if (inner.replaceAll("''", "").includes("'"))
			throw new FrontmatterError("unescaped single quote");
		return inner.replaceAll("''", "'");
	}
	if (
		[...PLAIN_SCALAR_START_FORBIDDEN].some((char) => value.startsWith(char)) ||
		value.includes(": ") ||
		value.includes(" #")
	)
		throw new FrontmatterError(`unsupported value: ${value}`);
	if (PLAIN_NULL.test(value)) return null;
	if (PLAIN_BOOLEAN.test(value)) return value.toLowerCase() === "true";
	if (PLAIN_INTEGER.test(value)) return Number(value.replace(/^\+/u, ""));
	if (PLAIN_FLOAT.test(value)) return Number(value);
	return value;
}

function parseSequence(
	lines: readonly Line[],
	start: number,
	indent: number,
): [Scalar[], number] {
	const items: Scalar[] = [];
	let index = start;
	for (
		let line = lines[index];
		line && line[0] === indent && line[1].startsWith("- ");
		line = lines[index]
	) {
		items.push(parseScalar(pythonStrip(line[1].slice(2))));
		index += 1;
	}
	return [items, index];
}

function parseMapping(
	lines: readonly Line[],
	start: number,
	indent: number,
): [Mapping, number] {
	const entries = new Map<string, Value>();
	let index = start;
	for (let line = lines[index]; line && line[0] === indent; line = lines[index]) {
		const text = line[1];
		const colon = text.indexOf(":");
		const key = pythonStrip(colon < 0 ? text : text.slice(0, colon));
		const value = colon < 0 ? "" : pythonStrip(text.slice(colon + 1));
		if (text.startsWith("- ") || colon < 0 || !key)
			throw new FrontmatterError(`expected a key and value: ${text}`);
		if (entries.has(key)) throw new FrontmatterError(`duplicate key: ${key}`);
		index += 1;
		const following = lines[index];
		if (value) entries.set(key, parseScalar(value));
		else if (
			following &&
			following[0] >= indent &&
			following[1].startsWith("- ")
		) {
			const [items, next] = parseSequence(lines, index, following[0]);
			entries.set(key, items);
			index = next;
		} else if (following && following[0] > indent) {
			const [mapping, next] = parseMapping(lines, index, following[0]);
			entries.set(key, mapping);
			index = next;
		} else entries.set(key, null);
	}
	const next = lines[index];
	if (next && next[0] > indent)
		throw new FrontmatterError(`unexpected indentation: ${next[1]}`);
	return [{ entries }, index];
}

function parseFrontmatter(text: string): Mapping {
	const lines: Line[] = [];
	const parts = text.split(LINE_BREAK);
	if (parts.at(-1) === "") parts.pop();
	for (const line of parts) {
		if (!pythonStrip(line) || pythonStrip(line, undefined, "left").startsWith("#"))
			continue;
		const content = pythonStrip(line, " ", "left");
		if (content.startsWith("\t"))
			throw new FrontmatterError("tabs cannot indent frontmatter");
		lines.push([
			line.length - content.length,
			pythonStrip(content, undefined, "right"),
		]);
	}
	const first = lines[0];
	if (first && first[0] !== 0)
		throw new FrontmatterError(`unexpected indentation: ${first[1]}`);
	const [frontmatter, index] = parseMapping(lines, 0, 0);
	const rest = lines[index];
	if (rest) throw new FrontmatterError(`unexpected indentation: ${rest[1]}`);
	return frontmatter;
}

const ALLOWED = new Set([
	"name",
	"description",
	"license",
	"allowed-tools",
	"metadata",
]);

export function validateSkill(skillPath: string): [boolean, string] {
	const skill = path.join(skillPath, "SKILL.md");
	let isFile = false;
	try {
		isFile = statSync(skill).isFile();
	} catch {}
	if (!isFile) return [false, "SKILL.md not found"];
	const content = readPythonText(skill);
	const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(content);
	if (!match) return [false, "Invalid frontmatter format"];
	const frontmatterText = match[1] ?? "";
	if (BLOCK_DESCRIPTION.test(frontmatterText))
		return [false, "Description must use an inline string value"];
	let frontmatter: Mapping;
	try {
		frontmatter = parseFrontmatter(frontmatterText);
	} catch (error) {
		if (!(error instanceof FrontmatterError)) throw error;
		return [false, `Invalid YAML in frontmatter: ${error.message}`];
	}
	const unexpected = [...frontmatter.entries.keys()].filter(
		(key) => !ALLOWED.has(key),
	);
	if (unexpected.length > 0)
		return [
			false,
			`Unexpected frontmatter keys: ${unexpected.sort().join(", ")}`,
		];
	const name = frontmatter.entries.get("name");
	if (typeof name !== "string" || !NAME.test(name) || codePoints(name) > 64)
		return [
			false,
			"Name must be nonempty hyphen-case and at most 64 characters",
		];
	if (name !== pathName(skillPath))
		return [false, "Name must match the skill directory"];
	const description = frontmatter.entries.get("description");
	if (
		typeof description !== "string" ||
		!pythonStrip(description) ||
		codePoints(description) > 1024 ||
		description.includes("\n") ||
		description.includes("\r")
	)
		return [
			false,
			"Description must be nonempty and at most 1024 characters",
		];
	if (description.includes("<") || description.includes(">"))
		return [false, "Description cannot contain angle brackets"];
	const instructions = pythonStrip(content.slice(match[0].length));
	if (
		!instructions ||
		DEFERRED.test(description) ||
		DEFERRED.test(instructions)
	)
		return [false, "Complete instructions and description are required"];
	return [true, "Skill is valid!"];
}

export function main(argv: readonly string[]): number {
	if (argv.length !== 1) {
		process.stderr.write(
			"Usage: node quick-validate.mts <skill_directory>\n",
		);
		return 1;
	}
	const [valid, message] = validateSkill(argv[0] ?? "");
	process.stdout.write(`${message}\n`);
	return valid ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
	process.exitCode = main(process.argv.slice(2));
