import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { DesignScorecardRow } from "../../src/design-scorecard.mts";

export type DesignScorecardEvidenceResult =
	| Readonly<{ ok: true }>
	| Readonly<{ ok: false; reason: string }>;

interface ParsedTestEntry {
	readonly fullName: string;
	readonly skipped: boolean;
	readonly only: boolean;
}

const manifestCache = new Map<string, boolean>();
const testEntriesCache = new Map<string, readonly ParsedTestEntry[]>();

function failure(reason: string): DesignScorecardEvidenceResult {
	return { ok: false, reason };
}

function isWithin(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return (
		path !== "" &&
		!path.startsWith(`..${sep}`) &&
		path !== ".." &&
		!isAbsolute(path)
	);
}

type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| JsonObject;

interface JsonObject {
	readonly [key: string]: JsonValue;
}

const objectTag = Object.prototype.toString;

function asJsonObject(value: JsonValue | undefined): JsonObject | undefined {
	return objectTag.call(value) === "[object Object]"
		? (value as JsonObject)
		: undefined;
}

function asJsonString(value: JsonValue | undefined): string | undefined {
	return objectTag.call(value) === "[object String]"
		? (value as string)
		: undefined;
}

function parseJsonValue(text: string): JsonValue | undefined {
	try {
		return JSON.parse(text) as JsonValue;
	} catch {
		return undefined;
	}
}

function packageRunsVitest(manifestPath: string): boolean {
	let rawText: string;
	try {
		rawText = readFileSync(manifestPath, "utf8");
	} catch {
		return false;
	}
	const cached = manifestCache.get(rawText);
	if (cached !== undefined) return cached;
	let result = false;
	const raw = asJsonObject(parseJsonValue(rawText));
	const scripts = asJsonObject(raw?.scripts);
	const test = asJsonString(scripts?.test);
	if (test !== undefined) {
		result = /^vitest run(?: --config [\w./-]+)?$/u.test(test);
	}
	manifestCache.set(rawText, result);
	return result;
}

function findPackageDirectory(
	filePath: string,
	repoRoot: string,
): string | undefined {
	let directory = dirname(filePath);
	while (isWithin(repoRoot, directory)) {
		if (existsSync(resolve(directory, "package.json"))) return directory;
		const parent = dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
	return undefined;
}

function matchesTestName(fullName: string, pattern: string): boolean {
	if (fullName.includes(pattern)) return true;
	try {
		return new RegExp(pattern).test(fullName);
	} catch {
		return false;
	}
}

interface Token {
	readonly kind: "ident" | "string" | "punct";
	readonly value: string;
}

function skipWhitespaceAndComments(source: string, start: number): number {
	let i = start;
	const n = source.length;
	while (i < n) {
		const ch = source.charCodeAt(i);
		if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
			i++;
			continue;
		}
		if (ch === 47 && i + 1 < n) {
			const next = source.charCodeAt(i + 1);
			if (next === 47) {
				i += 2;
				while (i < n && source.charCodeAt(i) !== 10) i++;
				continue;
			}
			if (next === 42) {
				i += 2;
				while (
					i + 1 < n &&
					!(source.charCodeAt(i) === 42 && source.charCodeAt(i + 1) === 47)
				) {
					i++;
				}
				i += 2;
				continue;
			}
		}
		break;
	}
	return i;
}

interface QuotedScan {
	readonly value: string;
	readonly next: number;
}

interface TemplateScan {
	readonly value: string;
	readonly simple: boolean;
	readonly next: number;
}

function readQuoted(source: string, start: number): QuotedScan {
	const quote = source[start];
	let i = start + 1;
	let out = "";
	const n = source.length;
	while (i < n) {
		const ch = source[i];
		if (ch === "\\") {
			const esc = source[i + 1] ?? "";
			if (esc === "n") out += "\n";
			else if (esc === "r") out += "\r";
			else if (esc === "t") out += "\t";
			else out += esc;
			i += 2;
			continue;
		}
		if (ch === quote) return { value: out, next: i + 1 };
		out += ch;
		i++;
	}
	return { value: out, next: n };
}

function readTemplateLiteral(source: string, start: number): TemplateScan {
	let i = start + 1;
	let out = "";
	let simple = true;
	const n = source.length;
	while (i < n) {
		const ch = source[i];
		if (ch === "\\") {
			const esc = source[i + 1] ?? "";
			if (esc === "n") out += "\n";
			else if (esc === "r") out += "\r";
			else if (esc === "t") out += "\t";
			else out += esc;
			i += 2;
			continue;
		}
		if (ch === "`") return { value: out, simple, next: i + 1 };
		if (ch === "$" && source[i + 1] === "{") {
			simple = false;
			let depth = 1;
			i += 2;
			while (i < n && depth > 0) {
				const inner = source[i];
				if (inner === "'" || inner === '"') {
					i = readQuoted(source, i).next;
				} else if (inner === "`") {
					i = readTemplateLiteral(source, i).next;
				} else if (inner === "{") {
					depth++;
					i++;
				} else if (inner === "}") {
					depth--;
					i++;
				} else if (inner === "/" && source[i + 1] === "/") {
					i += 2;
					while (i < n && source[i] !== "\n") i++;
				} else if (inner === "/" && source[i + 1] === "*") {
					i += 2;
					while (i + 1 < n && !(source[i] === "*" && source[i + 1] === "/"))
						i++;
					i += 2;
				} else {
					i++;
				}
			}
			continue;
		}
		out += ch;
		i++;
	}
	return { value: out, simple, next: n };
}

function isIdentStart(code: number): boolean {
	return (
		(code >= 65 && code <= 90) ||
		(code >= 97 && code <= 122) ||
		code === 95 ||
		code === 36
	);
}

function isIdentPart(code: number): boolean {
	return isIdentStart(code) || (code >= 48 && code <= 57);
}

function tokenizeTests(source: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	const n = source.length;
	while (i < n) {
		i = skipWhitespaceAndComments(source, i);
		if (i >= n) break;
		const ch = source[i];
		const code = source.charCodeAt(i);
		if (ch === "'" || ch === '"') {
			const quoted = readQuoted(source, i);
			tokens.push({ kind: "string", value: quoted.value });
			i = quoted.next;
			continue;
		}
		if (ch === "`") {
			const tpl = readTemplateLiteral(source, i);
			if (tpl.simple) tokens.push({ kind: "string", value: tpl.value });
			else tokens.push({ kind: "ident", value: "" });
			i = tpl.next;
			continue;
		}
		if (isIdentStart(code)) {
			let j = i + 1;
			while (j < n && isIdentPart(source.charCodeAt(j))) j++;
			tokens.push({ kind: "ident", value: source.slice(i, j) });
			i = j;
			continue;
		}
		if (
			ch === "{" ||
			ch === "}" ||
			ch === "(" ||
			ch === ")" ||
			ch === "." ||
			ch === "," ||
			ch === "[" ||
			ch === "]"
		) {
			tokens.push({ kind: "punct", value: ch });
			i++;
			continue;
		}
		i++;
	}
	return tokens;
}

function parseTestEntries(evidencePath: string): readonly ParsedTestEntry[] {
	const source = readFileSync(evidencePath, "utf8");
	const cached = testEntriesCache.get(source);
	if (cached !== undefined) return cached;
	const tokens = tokenizeTests(source);
	const tests: ParsedTestEntry[] = [];
	const suites: {
		name: string;
		skipped: boolean;
		only: boolean;
		braceDepth: number;
	}[] = [];
	let braceDepth = 0;
	let pendingDescribe:
		| { name: string; skipped: boolean; only: boolean; parenDepth: number }
		| undefined;

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === undefined) continue;
		if (token.kind === "punct") {
			if (token.value === "{") {
				braceDepth++;
				if (pendingDescribe !== undefined) {
					suites.push({
						name: pendingDescribe.name,
						skipped: pendingDescribe.skipped,
						only: pendingDescribe.only,
						braceDepth,
					});
					pendingDescribe = undefined;
				}
			} else if (token.value === "}") {
				while (
					suites.length > 0 &&
					(suites[suites.length - 1]?.braceDepth ?? 0) >= braceDepth
				) {
					suites.pop();
				}
				if (braceDepth > 0) braceDepth--;
			}
			continue;
		}
		if (
			token.kind === "ident" &&
			(token.value === "describe" ||
				token.value === "it" ||
				token.value === "test")
		) {
			const prev = tokens[i - 1];
			if (prev?.kind === "punct" && prev.value === ".") continue;
			const declName = token.value;
			const modifiers: string[] = [];
			let cursor = i + 1;
			while (cursor < tokens.length) {
				const cur = tokens[cursor];
				if (cur?.kind === "punct" && cur.value === ".") {
					const mod = tokens[cursor + 1];
					if (mod?.kind === "ident") {
						modifiers.push(mod.value);
						cursor += 2;
						if (
							tokens[cursor]?.kind === "punct" &&
							tokens[cursor]?.value === "("
						) {
							let look = cursor + 1;
							let depth = 1;
							while (look < tokens.length && depth > 0) {
								const t = tokens[look];
								if (t?.kind === "punct" && t.value === "(") depth++;
								else if (t?.kind === "punct" && t.value === ")") depth--;
								look++;
							}
							const after = tokens[look];
							if (
								after?.kind === "punct" &&
								(after.value === "(" || after.value === ".")
							) {
								cursor = look;
							}
						}
						continue;
					}
				}
				break;
			}
			const openParen = tokens[cursor];
			const nameToken = tokens[cursor + 1];
			if (
				openParen?.kind === "punct" &&
				openParen.value === "(" &&
				nameToken?.kind === "string"
			) {
				const skipped =
					suites.some((s) => s.skipped) ||
					modifiers.some((m) => m === "skip" || m === "todo");
				const only = suites.some((s) => s.only) || modifiers.includes("only");
				if (declName === "describe") {
					pendingDescribe = {
						name: nameToken.value,
						skipped,
						only,
						parenDepth: 1,
					};
				} else {
					const prefix = suites.map((s) => s.name);
					tests.push({
						fullName: [...prefix, nameToken.value].join(" "),
						skipped,
						only,
					});
				}
			}
		}
	}
	testEntriesCache.set(source, tests);
	return tests;
}

export function checkDesignScorecardEvidence(
	repoRoot: string,
	row: DesignScorecardRow,
): DesignScorecardEvidenceResult {
	const evidencePath = resolve(repoRoot, row.evidenceFile);
	if (
		!isWithin(repoRoot, evidencePath) ||
		!existsSync(evidencePath) ||
		!statSync(evidencePath).isFile()
	) {
		return failure(`evidence file does not exist: ${row.evidenceFile}`);
	}

	const packageDirectory = findPackageDirectory(evidencePath, repoRoot);
	if (packageDirectory === undefined) {
		return failure(`no owning package.json for ${row.evidenceFile}`);
	}
	if (!packageRunsVitest(resolve(packageDirectory, "package.json"))) {
		return failure(`owning package does not run Vitest: ${row.evidenceFile}`);
	}
	const packageRelativePath = relative(packageDirectory, evidencePath);
	if (
		!packageRelativePath.startsWith(`test${sep}`) &&
		!packageRelativePath.startsWith(`contracts${sep}`)
	) {
		return failure(
			`evidence file is outside the owning package test/contracts directories: ${row.evidenceFile}`,
		);
	}
	if (!/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(evidencePath)) {
		return failure(
			`evidence file is excluded by Vitest's default includes: ${row.evidenceFile}`,
		);
	}

	const tests = parseTestEntries(evidencePath);
	const hasOnly = tests.some((test) => !test.skipped && test.only);
	const found = tests.some(
		(test) =>
			!test.skipped &&
			(!hasOnly || test.only) &&
			matchesTestName(test.fullName, row.evidenceTest),
	);
	return found
		? { ok: true }
		: failure(
				`no enabled test matches ${JSON.stringify(row.evidenceTest)} in ${row.evidenceFile}`,
			);
}
