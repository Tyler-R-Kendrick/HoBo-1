import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { defaultLintCacheDir } from "./lint-cache.mts";
import { moduleFactsCache } from "./module-facts-cache.mts";
import { readModule } from "./test-import-specifiers.mts";
import { listPackageDirs } from "./workspace-packages.mts";

type OxcValue =
	| null
	| undefined
	| boolean
	| number
	| string
	| readonly OxcValue[]
	| OxcNode;

interface OxcNode {
	readonly type?: string;
	readonly name?: string;
	readonly object?: OxcNode;
	readonly property?: OxcNode;
	readonly computed?: boolean;
	readonly callee?: OxcNode;
	readonly id?: OxcNode | null;
	readonly init?: OxcNode | null;
	readonly superClass?: OxcNode | null;
	readonly arguments?: readonly OxcNode[];
	readonly argument?: OxcNode;
	readonly start?: number;
	readonly end?: number;
	readonly [key: string]: OxcValue;
}

interface OxcParserModule {
	parseSync(filename: string, source: string): { readonly program: OxcNode };
}

let cachedOxc: OxcParserModule | undefined;

function oxcParser(rootDir: string): OxcParserModule {
	if (cachedOxc !== undefined) return cachedOxc;
	const req = createRequire(import.meta.url);
	const resolved = req.resolve("oxc-parser", {
		paths: [
			rootDir,
			join(rootDir, "node_modules/.pnpm/node_modules"),
			join(import.meta.dirname, "../../node_modules/.pnpm/node_modules"),
		],
	});
	const loaded: OxcParserModule = req(resolved);
	cachedOxc = loaded;
	return loaded;
}

const tagOf = Object.prototype.toString;
const hasOwn = Object.prototype.hasOwnProperty;

function isOxcNode(value: OxcValue): value is OxcNode {
	return tagOf.call(value) === "[object Object]" && hasOwn.call(value, "type");
}

function memberPath(node: OxcNode | undefined | null): string | undefined {
	if (!node) return undefined;
	if (node.type === "Identifier" && node.name !== undefined) return node.name;
	if (
		node.type === "MemberExpression" &&
		!node.computed &&
		node.property?.type === "Identifier" &&
		node.property.name !== undefined
	) {
		const obj = memberPath(node.object);
		if (obj !== undefined) return `${obj}.${node.property.name}`;
	}
	return undefined;
}

function walkOxc(
	node: OxcNode,
	visit: (current: OxcNode, parent: OxcNode | undefined) => void,
	parent?: OxcNode,
): void {
	visit(node, parent);
	for (const key of Object.keys(node)) {
		if (key === "type" || key === "start" || key === "end") continue;
		const child = node[key];
		if (Array.isArray(child)) {
			for (const entry of child) {
				if (isOxcNode(entry)) walkOxc(entry, visit, node);
			}
		} else if (isOxcNode(child)) {
			walkOxc(child, visit, node);
		}
	}
}

export type DomainBoundaryViolation = Readonly<{
	file: string;
	rule:
		| "domain-no-raw-io"
		| "domain-no-secret-fields"
		| "domain-no-host-layer-import"
		| "domain-verify-required"
		| "domain-story-required";
	message: string;
}>;

export type DomainBoundaryReport = Readonly<{
	checkedFiles: readonly string[];
	checkedModels: readonly string[];
	violations: readonly DomainBoundaryViolation[];
}>;

const SKIPPED_DIRS = new Set([
	".git",
	".turbo",
	"dist",
	"fixtures",
	"node_modules",
]);

const FORBIDDEN_IO_MODULES = new Set([
	"child_process",
	"fs",
	"fs/promises",
	"http",
	"https",
	"mysql2",
	"net",
	"node:child_process",
	"node:fs",
	"node:fs/promises",
	"node:http",
	"node:https",
	"node:net",
	"node:sqlite",
	"pg",
	"undici",
]);

const SECRET_FIELD_PATTERN =
	/(?:"([^"]+)"|(?:\b(token|apiKey|api_key|secret|password|privateKey|accessToken|refreshToken|clientSecret|githubToken|credential)))\s*:/giu;

const SECRET_FIELD_ALLOWED = new Set(
	[
		"token",
		"apikey",
		"secret",
		"password",
		"privatekey",
		"accesstoken",
		"refreshtoken",
		"clientsecret",
		"githubtoken",
		"credential",
	].map((name) => name.toLowerCase()),
);

const HOST_LAYER_IMPORT_SCAN_DIRS = [
	"packages/internal/providers/iac/alchemy/src/host/ci",
	"packages/internal/providers/iac/alchemy-rivet/src/host",
	"packages/internal/providers/ci/ado/src",
	"packages/internal/providers/ci/cf/src",
	"packages/internal/providers/ci/dagger/src",
] as const;

const DOMAIN_PURE_IMPORT_PREFIXES = [
	"rivetkit",
	"@alchemy.run/",
	"effect",
	"@effect/",
] as const;

function toPosix(pathValue: string): string {
	return pathValue.replaceAll("\\", "/");
}

function resolveImportSegments(specifier: string): readonly string[] {
	const parts: string[] = [];
	for (const segment of toPosix(specifier).split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") {
			if (parts.length > 0) parts.pop();
			continue;
		}
		parts.push(segment);
	}
	return parts;
}

function hostLayerEscapeSpecifier(specifier: string): boolean {
	if (!specifier.includes("..")) return false;
	const parts = resolveImportSegments(specifier);
	if (parts[0] === "host") return true;
	return parts[0] === "ci-gh-actions" || parts.includes("ci-gh-actions");
}

export { hostLayerEscapeSpecifier };

export function isDomainPureImport(specifier: string): boolean {
	const normalized = toPosix(specifier);
	return DOMAIN_PURE_IMPORT_PREFIXES.some((prefix) => {
		const bare = prefix.replace(/\/$/u, "");
		if (normalized === bare) return true;
		if (prefix.endsWith("/")) return normalized.startsWith(prefix);
		return normalized.startsWith(`${bare}/`);
	});
}

function isHostLayerEscape(specifier: string): boolean {
	return hostLayerEscapeSpecifier(specifier);
}

function normalizeSecretFieldName(fieldName: string): string | null {
	const normalized = fieldName.replaceAll("_", "").toLowerCase();
	return SECRET_FIELD_ALLOWED.has(normalized) ? normalized : null;
}

function isForbiddenIoSpecifier(specifier: string): boolean {
	if (isDomainPureImport(specifier)) return false;
	if (FORBIDDEN_IO_MODULES.has(specifier)) return true;
	for (const mod of FORBIDDEN_IO_MODULES) {
		if (!mod.startsWith("node:") && specifier.startsWith(`${mod}/`))
			return true;
	}
	return false;
}

function listTsFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const out: string[] = [];
	const stack = [dir];
	while (stack.length > 0) {
		const current = stack.pop();
		if (current === undefined) continue;
		const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		for (const entry of entries) {
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRS.has(entry.name)) {
					stack.push(join(current, entry.name));
				}
				continue;
			}
			if (!entry.isFile()) continue;
			if (entry.name.endsWith(".d.ts")) continue;
			if (entry.name.endsWith(".ts") || entry.name.endsWith(".mts")) {
				out.push(join(current, entry.name));
			}
		}
	}
	return out.sort();
}

function findPackagesWithDomainDir(rootDir: string): string[] {
	const workspaceDirs = listPackageDirs(rootDir);
	if (workspaceDirs.length > 0) {
		return workspaceDirs
			.filter((rel) => rel.startsWith("packages/"))
			.map((rel) => join(rootDir, rel))
			.filter((dir) => existsSync(join(dir, "src", "domain")))
			.sort();
	}
	const packagesRoot = join(rootDir, "packages");
	if (!existsSync(packagesRoot)) return [];
	const found: string[] = [];
	const walk = (dir: string): void => {
		const domainDir = join(dir, "src", "domain");
		if (existsSync(domainDir)) {
			found.push(dir);
			return;
		}
		const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		for (const entry of entries) {
			if (!entry.isDirectory() || SKIPPED_DIRS.has(entry.name)) continue;
			if (entry.name === "src" || entry.name === "test") continue;
			walk(join(dir, entry.name));
		}
	};
	walk(packagesRoot);
	return found.sort();
}

function domainModels(rootDir: string, file: string, source: string): string[] {
	const { program } = oxcParser(rootDir).parseSync(file, source);
	const names: string[] = [];
	walkOxc(program, (node, parent) => {
		if (
			node.type === "CallExpression" &&
			memberPath(node.callee) === "Domain.Model"
		) {
			if (
				parent?.type === "VariableDeclarator" &&
				parent.id?.type === "Identifier" &&
				parent.id.name !== undefined
			) {
				names.push(parent.id.name);
			} else if (
				parent?.type === "ClassDeclaration" &&
				parent.superClass === node &&
				parent.id?.type === "Identifier" &&
				parent.id.name !== undefined
			) {
				names.push(parent.id.name);
			} else if (
				parent?.type === "ClassExpression" &&
				parent.superClass === node &&
				parent.id?.type === "Identifier" &&
				parent.id.name !== undefined
			) {
				names.push(parent.id.name);
			} else {
				names.push(file);
			}
		}
	});
	return names;
}

function collectStoryCoverage(
	rootDir: string,
	file: string,
	verified: Set<string>,
	exercised: Set<string>,
): void {
	const source = readFileSync(file, "utf8");
	if (!source.includes("Story.make")) return;
	const { program } = oxcParser(rootDir).parseSync(file, source);
	const runners = new Map<string, string>();
	walkOxc(program, (node) => {
		if (
			node.type === "VariableDeclarator" &&
			node.id?.type === "Identifier" &&
			node.id.name !== undefined &&
			node.init?.type === "CallExpression" &&
			memberPath(node.init.callee) === "Story.make"
		) {
			const model = node.init.arguments?.[0];
			const modelName = memberPath(model);
			if (modelName !== undefined) runners.set(node.id.name, modelName);
		}
		if (
			node.type === "AwaitExpression" &&
			node.argument?.type === "CallExpression" &&
			memberPath(node.argument.callee) === "Effect.runPromise"
		) {
			const call = node.argument.arguments?.[0];
			if (call?.type === "CallExpression") {
				const callee = memberPath(call.callee);
				const model = callee !== undefined ? runners.get(callee) : undefined;
				if (model !== undefined) {
					((call.arguments?.length ?? 0) === 0 ? verified : exercised).add(
						model,
					);
				}
			}
		}
	});
}

export function checkDomainBoundaries(rootDir: string): DomainBoundaryReport {
	const packageDirs = findPackagesWithDomainDir(rootDir);
	const facts = moduleFactsCache(rootDir, defaultLintCacheDir(rootDir));
	const importsOf = (file: string, source: string) =>
		facts.read(file, source, () => readModule(source, file)).imports;
	const checkedFiles: string[] = [];
	const checkedModels: string[] = [];
	const violations: DomainBoundaryViolation[] = [];

	for (const pkgDir of packageDirs) {
		const domainFiles = listTsFiles(join(pkgDir, "src", "domain"));
		const models = new Map<string, string>();

		for (const absFile of domainFiles) {
			const relFile = toPosix(relative(rootDir, absFile));
			checkedFiles.push(relFile);
			const source = readFileSync(absFile, "utf8");

			for (const entry of importsOf(relFile, source)) {
				if (isHostLayerEscape(entry.specifier)) {
					violations.push({
						file: relFile,
						rule: "domain-no-host-layer-import",
						message: `domain must not import the host layer via "${entry.specifier}"`,
					});
				}
				if (isForbiddenIoSpecifier(entry.specifier)) {
					violations.push({
						file: relFile,
						rule: "domain-no-raw-io",
						message: `forbidden raw I/O import "${entry.specifier}" inside src/domain`,
					});
				}
			}

			if (
				source.includes("Domain.Event(") ||
				source.includes("Domain.Aggregate(")
			) {
				SECRET_FIELD_PATTERN.lastIndex = 0;
				const seenFields = new Set<string>();
				let match = SECRET_FIELD_PATTERN.exec(source);
				while (match !== null) {
					const raw = match[1] ?? match[2];
					if (raw !== undefined) {
						const normalized = normalizeSecretFieldName(raw);
						if (normalized !== null && !seenFields.has(normalized)) {
							seenFields.add(normalized);
							violations.push({
								file: relFile,
								rule: "domain-no-secret-fields",
								message: `secret-shaped schema field "${raw}" is prohibited in Domain.Event / Domain.Aggregate`,
							});
						}
					}
					match = SECRET_FIELD_PATTERN.exec(source);
				}
			}

			if (source.includes("Domain.Model")) {
				for (const model of domainModels(rootDir, relFile, source))
					models.set(model, relFile);
			}
		}

		if (models.size === 0) continue;
		checkedModels.push(toPosix(relative(rootDir, pkgDir)));
		const verified = new Set<string>();
		const exercised = new Set<string>();
		for (const file of listTsFiles(join(pkgDir, "test"))) {
			if (file.endsWith(".test.ts"))
				collectStoryCoverage(rootDir, file, verified, exercised);
		}
		for (const [model, file] of models) {
			if (!verified.has(model))
				violations.push({
					file,
					rule: "domain-verify-required",
					message: `${model} needs an awaited Effect.runPromise(story()) to build and verify its model layer`,
				});
			if (!exercised.has(model))
				violations.push({
					file,
					rule: "domain-story-required",
					message: `${model} needs an awaited Effect.runPromise(story(...steps)) using Story.make`,
				});
		}
	}

	for (const relDir of HOST_LAYER_IMPORT_SCAN_DIRS) {
		const scanRoot = join(rootDir, relDir);
		for (const absFile of listTsFiles(scanRoot)) {
			const relFile = toPosix(relative(rootDir, absFile));
			checkedFiles.push(relFile);
			const source = readFileSync(absFile, "utf8");
			for (const entry of importsOf(relFile, source)) {
				if (isHostLayerEscape(entry.specifier)) {
					violations.push({
						file: relFile,
						rule: "domain-no-host-layer-import",
						message: `module must not import the host layer via "${entry.specifier}"`,
					});
				}
			}
		}
	}

	facts.save();
	return { checkedFiles, checkedModels, violations };
}
