import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import ts from "typescript";

export const ROOT_VITEST_SHARDS = 4;

export const rootUnitPatterns = ["test/*test.ts", "test/*test.mjs"];

export interface TestShard {
	index: number;
	count: number;
}

export function gitLsFiles(patterns: string[]): string[] {
	const result = spawnSync("git", ["ls-files", ...patterns], {
		encoding: "utf8",
		shell: false,
		maxBuffer: 32 * 1024 * 1024,
	});
	if (result.error || result.status !== 0) {
		throw new Error(
			result.stderr || result.error?.message || "git ls-files failed",
		);
	}
	return result.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

export function isNodeTestSource(source: string, file = "test.ts"): boolean {
	if (
		!/\b(?:from\s+|require\s*\(\s*|import\s*(?:\(\s*)?)["'`](?:node:test|\.\/support\/test-runner\.ts)["'`]/u.test(
			source,
		)
	)
		return false;
	const kind = /\.[jt]sx$/u.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
	const parsed = ts.createSourceFile(
		file,
		source,
		ts.ScriptTarget.Latest,
		true,
		kind,
	);
	const namesNodeTest = (node: ts.Node | undefined) =>
		Boolean(
			node &&
				ts.isStringLiteralLike(node) &&
				(node.text === "node:test" || node.text === "./support/test-runner.ts"),
		);
	const visit = (node: ts.Node): boolean => {
		if (ts.isImportDeclaration(node) && namesNodeTest(node.moduleSpecifier)) {
			const clause = node.importClause;
			if (!clause) return true;
			if (clause.isTypeOnly) return false;
			const named = clause.namedBindings;
			return Boolean(
				clause.name ||
					!named ||
					!ts.isNamedImports(named) ||
					named.elements.length === 0 ||
					named.elements.some((element) => !element.isTypeOnly),
			);
		}
		if (ts.isExportDeclaration(node) && namesNodeTest(node.moduleSpecifier)) {
			if (node.isTypeOnly) return false;
			const named = node.exportClause;
			return (
				!named ||
				!ts.isNamedExports(named) ||
				named.elements.length === 0 ||
				named.elements.some((element) => !element.isTypeOnly)
			);
		}
		if (ts.isExternalModuleReference(node) && namesNodeTest(node.expression))
			return (
				!ts.isImportEqualsDeclaration(node.parent) || !node.parent.isTypeOnly
			);
		if (
			ts.isCallExpression(node) &&
			(node.expression.kind === ts.SyntaxKind.ImportKeyword ||
				(ts.isIdentifier(node.expression) &&
					node.expression.text === "require")) &&
			namesNodeTest(node.arguments[0])
		)
			return true;
		return ts.forEachChild(node, visit) === true;
	};
	return visit(parsed);
}

export function isNodeTestFile(file: string): boolean {
	return isNodeTestSource(readFileSync(file, "utf8"), file);
}

export function rootUnitTestFiles(): string[] {
	return gitLsFiles(rootUnitPatterns);
}

export function readShard(args: string[]): TestShard | undefined {
	const argument = args.find((arg) => arg.startsWith("--shard="));
	if (argument === undefined) return undefined;
	const match = /^--shard=(\d+)\/(\d+)$/.exec(argument);
	if (match === null) {
		throw new Error(
			`invalid shard ${argument}; expected --shard=<index>/<count>`,
		);
	}
	const index = Number(match[1]);
	const count = Number(match[2]);
	if (count < 1 || index < 0 || index >= count) {
		throw new Error(`invalid shard ${argument}; expected 0 <= index < count`);
	}
	return { index, count };
}

export function readFilesFrom(args: string[]): ReadonlySet<string> | undefined {
	const argument = args.find((arg) => arg.startsWith("--files-from="));
	if (argument === undefined) return undefined;
	return new Set(
		readFileSync(argument.slice("--files-from=".length), "utf8")
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter(Boolean),
	);
}

function shardIndex(value: string, count: number): number {
	return createHash("sha256").update(value).digest().readUInt32BE(0) % count;
}

export function selectShard(files: string[], shard: TestShard): string[] {
	return files.filter((file) => shardIndex(file, shard.count) === shard.index);
}

export const rootUnitTaskNames = Array.from(
	{ length: ROOT_VITEST_SHARDS },
	(_, index) => `//#test:unit:root:${index}`,
);
