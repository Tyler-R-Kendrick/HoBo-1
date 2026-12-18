#!/usr/bin/env node
import {
	type Dirent,
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { importSpecifiersOf } from "../lib/test-import-specifiers.mts";

const scriptsDir = dirname(fileURLToPath(import.meta.url));

export interface VocabularyFinding {
	readonly rule: number;
	readonly path: string;
	readonly line: number;
	readonly name: string;
	readonly detail: string;
}

interface AllowEntry {
	readonly rule: number;
	readonly path: string;
	readonly reason: string;
	readonly names?: readonly string[];
}

const NEVER_SCANNED = [
	"scripts/checks/fleet-vocabulary.mts",
	"scripts/checks/fleet-vocabulary-allow.json",
	"scripts/test/check-fleet-vocabulary.test.ts",
	"scripts/test/fixtures/fleet-vocabulary/**",
	"docs/**",
	"apps/site/**",
] as const;

const SKIPPED_DIRECTORIES = new Set([
	"node_modules",
	".git",
	"dist",
	".turbo",
	"coverage",
]);

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;

const RULE_3_NAMES = new Set([
	"verifyDpopProof",
	"mintDpopProof",
	"jwkThumbprint",
	"signEnvelope",
	"verifyEnvelope",
	"rankMembers",
	"rankNodes",
	"claimTurn",
	"proposeAssignment",
	"resolveAssignment",
]);

const RULE_4_MESSAGES = new Set([
	"MemberRecord",
	"FleetRecord",
	"Observation",
	"Assignment",
	"WorkOffer",
	"WorkOrder",
	"Claim",
	"SessionGrant",
]);

const RULE_5 = /InternalMesh|INTERNAL_MESH|internalMesh/u;

const CI = ["HOBO", "CI"].join("_");
const RULE_6 = new RegExp(
	String.raw`\b(?:${CI}_MESH_[A-Z0-9_]*|${CI}_NATS_[A-Z0-9_]*|${CI}_FLEET_CAPACITY[A-Z0-9_]*|${CI}_FLEET_STATE|${CI}_FLEET_ROUTES|${CI}_LOCAL_RUNNER|${CI}_LOCAL_REPOSITORY|${CI}_LOCAL_TRUSTED|HOBO_TAILSCALE_AUTHKEY)\b`,
	"gu",
);

const RULE_7_DELETES = [
	"packages/internal/providers/runtime/connectivity/src/crypto/dpop.ts",
	"packages/internal/providers/runtime/connectivity/src/crypto/jwt-svid.ts",
	"packages/internal/ci/core/src/mesh/**",
	"packages/internal/ci/core/src/fleet-overflow.ts",
	"packages/internal/ci/core/scripts/fleet-docs.ts",
	"apps/cli/src/ci-mesh-status.ts",
	"apps/cli/test/bare-metal-mesh.test.ts",
	"packages/internal/economics/backend-routing/src/assignment.ts",
	"packages/internal/economics/backend-routing/src/ephemeral-replica.ts",
	"packages/internal/economics/backend-routing/src/backend.ts",
	"packages/internal/economics/backend-routing/test/ephemeral-replica.test.ts",
	"packages/internal/economics/backend-routing/test/fixtures.ts",
	"packages/internal/economics/backend-routing/test/replica-pact.test.ts",
	"packages/internal/economics/backend-routing/test/replica-pact.ts",
	"packages/internal/economics/backend-routing/contracts/ephemeral-assignment-replica.pact.json",
	"packages/internal/data/postgres/src/fleet/policy.ts",
	"packages/internal/data/postgres/test/fleet-assignment.test.ts",
	"scripts/ci/load-fleet-capacity.mts",
	"packages/internal/providers/ci/gh-actions/src/mesh-nats.ts",
	"packages/internal/providers/ci/gh-actions/src/mesh-records.ts",
	"packages/internal/providers/ci/gh-actions/src/mesh-nodes-reader.ts",
	"packages/internal/providers/ci/gh-actions/src/mesh-node.ts",
	"packages/internal/providers/ci/gh-actions/src/mesh-join.ts",
	"packages/internal/providers/ci/gh-actions/src/mesh-worker.ts",
	"packages/internal/providers/ci/gh-actions/src/fleet-state.ts",
	"packages/internal/providers/ci/gh-actions/src/fleet-capacity.ts",
	"packages/internal/providers/ci/gh-actions/src/fleet-routes.ts",
	"packages/internal/providers/ci/gh-actions/src/fleet-absorb.ts",
	"packages/internal/providers/ci/gh-actions/src/local-runner.ts",
	"packages/internal/providers/ci/gh-actions/scripts/local-runner.ts",
	"packages/internal/providers/ci/gh-actions/scripts/mesh-trust.mts",
	"packages/internal/providers/ci/gh-actions/scripts/mesh-demo.mts",
	"packages/internal/providers/ci/gh-actions/data-models/mesh.proto",
	"packages/internal/providers/ci/gh-actions/src/_generated/mesh_pb.ts",
] as const;

const RULE_9 = /^(?:Fleet|fleet|FLEET_)/u;

interface Rule {
	readonly rule: number;
	readonly pathspecs: readonly string[];
	readonly except?: readonly string[];
}

const PACKAGE_ROOTS = [
	"packages/internal/*/*",
	"packages/internal/providers/*/*",
	"packages/*/*",
	"apps/*",
	"tools/*",
] as const;

function inPackages(...tails: readonly string[]): string[] {
	return PACKAGE_ROOTS.flatMap((root) =>
		tails.map((tail) => `${root}/${tail}`),
	);
}

const IMPORT_PATHSPECS = [
	...inPackages("src/**", "test/**", "package.json"),
	"scripts/**",
] as const;

const RULES: readonly Rule[] = [
	{ rule: 1, pathspecs: IMPORT_PATHSPECS },
	{ rule: 2, pathspecs: IMPORT_PATHSPECS },
	{ rule: 3, pathspecs: [...inPackages("src/**"), "scripts/**"] },
	{
		rule: 4,
		pathspecs: ["packages/**/*.proto", "apps/**/*.proto", "tools/**/*.proto"],
	},
	{
		rule: 5,
		pathspecs: [...inPackages("src/**", "test/**"), "scripts/**"],
	},
	{
		rule: 6,
		pathspecs: [
			...inPackages("src/**", "test/**", "scripts/**"),
			"scripts/**",
			".github/**",
			".devcontainer/**",
			"deploy/**",
		],
	},
	{ rule: 8, pathspecs: [...IMPORT_PATHSPECS, ".github/**"] },
	{
		rule: 9,
		pathspecs: [...inPackages("src/**"), "scripts/**"],
		except: ["packages/internal/fleet/**"],
	},
];

const globCache = new Map<string, RegExp>();

export function matchesGlob(path: string, glob: string): boolean {
	let pattern = globCache.get(glob);
	if (pattern === undefined) {
		let source = "";
		for (let index = 0; index < glob.length; index += 1) {
			const char = glob[index];
			if (glob.startsWith("**/", index)) {
				source += "(?:.*/)?";
				index += 2;
			} else if (glob.startsWith("/**", index) && index + 3 === glob.length) {
				source += "(?:/.*)?";
				index += 2;
			} else if (glob.startsWith("**", index)) {
				source += ".*";
				index += 1;
			} else if (char === "*") source += "[^/]*";
			else source += (char ?? "").replace(/[.+?^${}()|[\]\\]/gu, "\\$&");
		}
		pattern = new RegExp(`^${source}$`, "u");
		globCache.set(glob, pattern);
	}
	return pattern.test(path);
}

function walk(root: string, relative: string, out: string[]): void {
	let entries: Dirent[];
	try {
		entries = readdirSync(join(root, relative), { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
		if (NEVER_SCANNED.some((glob) => matchesGlob(path, glob))) continue;
		if (entry.isDirectory()) {
			if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
			walk(root, path, out);
		} else if (entry.isFile()) out.push(path);
	}
}

function loadAllowlist(file: string): readonly AllowEntry[] {
	return JSON.parse(readFileSync(file, "utf8"));
}

function lineOf(text: string, offset: number): number {
	let line = 1;
	for (let index = 0; index < offset && index < text.length; index += 1)
		if (text.charCodeAt(index) === 10) line += 1;
	return line;
}

function scriptKind(path: string): ts.ScriptKind {
	if (path.endsWith(".tsx")) return ts.ScriptKind.TSX;
	if (path.endsWith(".jsx")) return ts.ScriptKind.JSX;
	if (/\.[cm]?js$/u.test(path)) return ts.ScriptKind.JS;
	return ts.ScriptKind.TS;
}

function parse(path: string, text: string): ts.SourceFile {
	return ts.createSourceFile(
		path,
		text,
		ts.ScriptTarget.Latest,
		true,
		scriptKind(path),
	);
}

function isNatsSpecifier(specifier: string): boolean {
	return specifier.startsWith("@nats-io/");
}

function isIrohSpecifier(specifier: string): boolean {
	return (
		specifier === "@number0/iroh" || specifier.startsWith("@number0/iroh/")
	);
}

function isRetiredSpecifier(specifier: string): boolean {
	return [
		/^@hobo\/backend-fleet(?:\/.*)?$/u,
		/^@hobo\/ci-core\/mesh(?:\/.*)?$/u,
	].some((pattern) => pattern.test(specifier));
}

const RETIRED_TEXT =
	/(?<![\w@/.-])@hobo\/(?:backend-fleet|ci-core\/mesh)(?![\w-])/gu;

type DependencyMap = Readonly<Record<string, string>>;

function dependenciesOf(text: string): string[] {
	try {
		const manifest: Readonly<Record<string, DependencyMap | undefined>> =
			JSON.parse(text);
		return [
			"dependencies",
			"devDependencies",
			"peerDependencies",
			"optionalDependencies",
		].flatMap((field) =>
			Object.keys(
				(Object.hasOwn(manifest, field) ? manifest[field] : undefined) ?? {},
			),
		);
	} catch {
		return [];
	}
}

function declarationNames(
	source: ts.SourceFile,
): Array<{ name: string; node: ts.Node }> {
	const found: Array<{ name: string; node: ts.Node }> = [];
	const nameOf = (name: ts.Node | undefined): string | undefined =>
		name !== undefined &&
		(ts.isIdentifier(name) ||
			ts.isStringLiteral(name) ||
			ts.isPrivateIdentifier(name))
			? name.text
			: undefined;
	const isFunctionLike = (node: ts.Node | undefined): boolean =>
		node !== undefined &&
		(ts.isArrowFunction(node) || ts.isFunctionExpression(node));
	const visit = (node: ts.Node): void => {
		let name: string | undefined;
		if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))
			name = nameOf(node.name);
		else if (ts.isVariableDeclaration(node)) name = nameOf(node.name);
		else if (
			(ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) &&
			isFunctionLike(node.initializer)
		)
			name = nameOf(node.name);
		if (name !== undefined) found.push({ name, node });
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

function hasExport(node: ts.Node): boolean {
	return (
		ts.canHaveModifiers(node) &&
		(ts.getModifiers(node) ?? []).some(
			(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
		)
	);
}

function bindingNames(name: ts.BindingName): string[] {
	if (ts.isIdentifier(name)) return [name.text];
	return name.elements.flatMap((element) =>
		ts.isOmittedExpression(element) ? [] : bindingNames(element.name),
	);
}

function exportedNames(
	source: ts.SourceFile,
): Array<{ name: string; node: ts.Node }> {
	const found: Array<{ name: string; node: ts.Node }> = [];
	for (const statement of source.statements) {
		if (
			(ts.isFunctionDeclaration(statement) ||
				ts.isClassDeclaration(statement) ||
				ts.isInterfaceDeclaration(statement) ||
				ts.isTypeAliasDeclaration(statement) ||
				ts.isEnumDeclaration(statement)) &&
			hasExport(statement) &&
			statement.name !== undefined
		)
			found.push({ name: statement.name.text, node: statement });
		else if (ts.isVariableStatement(statement) && hasExport(statement))
			for (const declaration of statement.declarationList.declarations)
				for (const name of bindingNames(declaration.name))
					found.push({ name, node: declaration });
		else if (
			ts.isExportDeclaration(statement) &&
			statement.exportClause !== undefined &&
			ts.isNamedExports(statement.exportClause)
		)
			for (const element of statement.exportClause.elements)
				found.push({ name: element.name.text, node: element });
	}
	return found;
}

function identifiers(
	source: ts.SourceFile,
): Array<{ name: string; node: ts.Node }> {
	const found: Array<{ name: string; node: ts.Node }> = [];
	const visit = (node: ts.Node): void => {
		if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node))
			found.push({ name: node.text, node });
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

export function scanVocabulary(
	root: string,
	allowlistFile: string = join(scriptsDir, "fleet-vocabulary-allow.json"),
): VocabularyFinding[] {
	const allow = loadAllowlist(allowlistFile);
	const files: string[] = [];
	for (const top of [
		"packages",
		"apps",
		"tools",
		"scripts",
		".github",
		".devcontainer",
		"deploy",
	])
		walk(root, top, files);
	files.sort();

	const findings: VocabularyFinding[] = [];
	const allowed = (rule: number, path: string, name?: string): boolean =>
		allow.some(
			(entry) =>
				entry.rule === rule &&
				matchesGlob(path, entry.path) &&
				(entry.names === undefined ||
					(name !== undefined && entry.names.includes(name))),
		);
	const inScope = (rule: Rule, path: string): boolean =>
		rule.pathspecs.some((glob) => matchesGlob(path, glob)) &&
		!(rule.except ?? []).some((glob) => matchesGlob(path, glob)) &&
		!allowed(rule.rule, path);

	for (const path of files) {
		const scopes = new Set(
			RULES.filter((rule) => inScope(rule, path)).map((rule) => rule.rule),
		);
		if (scopes.size === 0) continue;
		const absolute = join(root, path);
		if (statSync(absolute).size > 4 * 1024 * 1024) continue;
		const text = readFileSync(absolute, "utf8");
		if (text.includes("\u0000")) continue;
		const code = CODE.test(path);
		const manifest = path.endsWith("/package.json");
		let parsed: ts.SourceFile | undefined;
		const source = (): ts.SourceFile => {
			parsed ??= parse(path, text);
			return parsed;
		};
		const addAt = (
			rule: number,
			offset: number,
			name: string,
			detail: string,
		): void => {
			findings.push({ rule, path, line: lineOf(text, offset), name, detail });
		};
		const addNode = (
			rule: number,
			node: ts.Node,
			name: string,
			detail: string,
		): void => {
			const start = node.getStart(source());
			addAt(rule, start, name, detail);
		};

		const specifierRules: Array<[number, (s: string) => boolean, string]> = [
			[1, isNatsSpecifier, "@nats-io/"],
			[2, isIrohSpecifier, "@number0/iroh"],
			[8, isRetiredSpecifier, "@hobo/"],
		];
		for (const [rule, matches, needle] of specifierRules) {
			if (!scopes.has(rule) || !text.includes(needle)) continue;
			if (code) {
				for (const { specifier } of importSpecifiersOf(text, path))
					if (matches(specifier))
						addAt(
							rule,
							text.indexOf(specifier),
							specifier,
							`imports ${specifier}`,
						);
			} else if (rule === 8) {
				for (const match of text.matchAll(RETIRED_TEXT))
					addAt(rule, match.index ?? 0, match[0], `names ${match[0]}`);
			} else if (manifest) {
				for (const dependency of dependenciesOf(text))
					if (matches(dependency))
						addAt(
							rule,
							text.indexOf(`"${dependency}"`),
							dependency,
							`depends on ${dependency}`,
						);
			}
		}

		if (
			scopes.has(3) &&
			code &&
			[...RULE_3_NAMES].some((name) => text.includes(name))
		)
			for (const { name, node } of declarationNames(source()))
				if (RULE_3_NAMES.has(name))
					addNode(
						3,
						node,
						name,
						`declares ${name}, which only @hobo/fleet-core may implement`,
					);

		if (scopes.has(4) && path.endsWith(".proto")) {
			const stripped = text.replace(/\/\/[^\n]*/gu, (comment) =>
				" ".repeat(comment.length),
			);
			for (const match of stripped.matchAll(/\bmessage\s+([A-Za-z_]\w*)/gu)) {
				const name = match[1] ?? "";
				if (RULE_4_MESSAGES.has(name))
					addAt(
						4,
						match.index ?? 0,
						name,
						`declares message ${name}, a fleet record`,
					);
			}
		}

		if (scopes.has(5) && RULE_5.test(text)) {
			if (code) {
				for (const { name, node } of identifiers(source()))
					if (RULE_5.test(name)) addNode(5, node, name, `identifier ${name}`);
			} else {
				for (const match of text.matchAll(/[A-Za-z_$][\w$]*/gu))
					if (RULE_5.test(match[0]))
						addAt(5, match.index ?? 0, match[0], `identifier ${match[0]}`);
			}
		}

		if (scopes.has(6))
			for (const match of text.matchAll(RULE_6))
				addAt(
					6,
					match.index ?? 0,
					match[0],
					`names removed variable ${match[0]}`,
				);

		if (scopes.has(9) && code && /\b(?:Fleet|fleet|FLEET_)/u.test(text))
			for (const { name, node } of exportedNames(source()))
				if (RULE_9.test(name) && !allowed(9, path, name))
					addNode(9, node, name, `exports ${name} outside the fleet packages`);
	}

	for (const entry of RULE_7_DELETES) {
		const path = entry.replace(/\/\*\*$/u, "");
		if (allowed(7, path)) continue;
		if (existsSync(join(root, path)))
			findings.push({
				rule: 7,
				path,
				line: 0,
				name: path,
				detail: `${path} is deleted by the fleet work and still exists`,
			});
	}

	return findings.sort(
		(a, b) =>
			a.rule - b.rule || a.path.localeCompare(b.path) || a.line - b.line,
	);
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	const args = process.argv.slice(2);
	const rootArg = args
		.find((arg) => arg.startsWith("--root="))
		?.slice("--root=".length);
	const root = rootArg ? resolve(rootArg) : resolve(scriptsDir, "..", "..");
	const under = args
		.filter((arg) => arg.startsWith("--under="))
		.map((arg) => arg.slice("--under=".length));
	const findings = scanVocabulary(root).filter(
		(finding) =>
			under.length === 0 ||
			under.some((prefix) => finding.path.startsWith(prefix)),
	);
	if (args.includes("--json"))
		process.stdout.write(`${JSON.stringify({ findings }, null, "\t")}\n`);
	for (const finding of findings)
		process.stderr.write(
			`rule ${finding.rule}: ${finding.path}${finding.line > 0 ? `:${finding.line}` : ""}: ${finding.detail}\n`,
		);
	if (findings.length > 0) {
		process.stderr.write(`fleet:vocabulary: ${findings.length} finding(s)\n`);
		process.exit(1);
	}
	if (!args.includes("--json"))
		process.stdout.write("fleet:vocabulary: no findings\n");
}
