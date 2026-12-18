import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const IMPLEMENTATION_EXTENSIONS = new Set([
	".cjs",
	".cts",
	".cue",
	".js",
	".json",
	".mjs",
	".mts",
	".proto",
	".ts",
	".wit",
]);

const DOC_ONLY_EXTENSIONS = new Set([".md", ".mdx", ".txt"]);
const SOURCE_EXTENSIONS = new Set([
	".cjs",
	".cts",
	".cue",
	".js",
	".jsx",
	".mjs",
	".mts",
	".proto",
	".ts",
	".tsx",
	".wit",
]);

const SCRIPT_EXTENSIONS = new Set([
	".cjs",
	".cts",
	".js",
	".jsx",
	".mjs",
	".mts",
	".ts",
	".tsx",
]);
const JSX_EXTENSIONS = new Set([".jsx", ".tsx"]);
const TEST_SOURCE_PATH =
	/(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[^/]+$/u;
const IDENTIFIER = /^[A-Za-z_$#][\w$]*$/u;
const PARSER_NAME_WORDS = / (parse|decode|parser|decoder) /u;
const EVENT_STORE_WORDS = / event stores? /u;
const EVENT_TYPE_WORDS = / (events?|commands?) /u;
const STORE_WORDS = / stores? /u;
const READ_SIDE_NAME_WORDS =
	/ (projections?|projector|materialized views?|read models?|folds?|reducers?|snapshot stores?) /u;
const BRAND_PROPERTY = /^_*brand$/iu;
const TYPE_DECLARATION_KEYWORDS = new Set(["class", "interface", "enum"]);
const VALUE_DECLARATION_KEYWORDS = new Set(["function", "const", "let", "var"]);
const METHOD_PRECEDERS = new Set([
	"{",
	"}",
	";",
	",",
	"*",
	"abstract",
	"async",
	"get",
	"override",
	"private",
	"protected",
	"public",
	"readonly",
	"set",
	"static",
]);
const CLASS_FIELD_MODIFIERS = new Set([
	"override",
	"private",
	"protected",
	"public",
	"readonly",
	"static",
]);
const FUNCTION_VALUE_STARTS = new Set(["(", "async", "function"]);
const DATA_MODEL_DECLARATION =
	/\b(?:message|enum|service|record|variant|resource)\s+([A-Za-z_][\w-]*)|(?:^|\s)#([A-Za-z_]\w*)\s*:/gu;
const LITERAL_PLACEHOLDER = '""';

const PRODUCTION_PACKAGE_PARENTS = new Set(["packages", "apps", "tools"]);
const PROVIDERS_FAMILY = "providers";
const PRODUCTION_PACKAGE_DEPTH = new Map([
	["packages", 3],
	["apps", 2],
	["tools", 2],
]);

export function isProductionPackageRoot(packageRoot) {
	return PRODUCTION_PACKAGE_PARENTS.has(
		normalizePath(packageRoot).split("/")[0],
	);
}

function isWorkspacePackageRoot(root, packageRoot) {
	return (
		!/^(?:apps|tools)\//u.test(packageRoot) ||
		existsSync(path.join(root, ...packageRoot.split("/"), "package.json"))
	);
}

const PRODUCTION_CHECKS = [
	{
		code: "missing-data-models-folder",
		message:
			"Define protobuf records and CUE constraints inside the package-local data-models/ folder (at least one .proto and one .cue).",
		passes: (evidence) =>
			evidence.hasDataModelsProto && evidence.hasDataModelsCue,
	},
	{
		code: "misplaced-data-model",
		message:
			"Move all .proto/.cue files under the package-local data-models/ folder; production packages allow no other location.",
		passes: (evidence) => !evidence.hasMisplacedDataModel,
	},
	{
		code: "missing-contracts-pact",
		message:
			"Keep executable PACT consumer/provider evidence (*.pact.json with consumer, provider, interactions) under the package-local contracts/ folder.",
		passes: (evidence) => evidence.hasContractsPact,
	},
];

const REQUIRED_CHECKS = [
	{
		code: "missing-pact-contract",
		message:
			"Add an executable PACT contract for each changed service boundary.",
		passes: (evidence) => evidence.hasPactContract,
	},
	{
		code: "missing-protobuf-definition",
		message:
			"Define changed records, messages, data shapes, and objects in protobuf.",
		passes: (evidence) => evidence.hasProtobufDefinition,
	},
	{
		code: "missing-cue-constraints",
		message:
			"Add CUE constraints for every protobuf type in the changed package.",
		passes: (evidence) => evidence.hasCueConstraints,
	},
	{
		code: "missing-parse-derived-type",
		message:
			"Source that accepts raw input (unknown, JSON.parse, .json()) must declare its own parse/decode function, method, or const, or a branded/derived type; calls to built-in or library parsers do not count.",
		passes: (evidence) => evidence.hasParseDerivedTypes,
	},
	{
		code: "missing-event-architecture",
		message:
			"Source that names an event store must also declare an event or command type and a read side (projection, materialized view, read model, fold, reducer, or snapshot store).",
		passes: (evidence) => evidence.hasEventArchitecture,
	},
	{
		code: "parallel-proto-type",
		message: (evidence) =>
			`Import generated types from src/_generated/**_pb.ts instead of hand-declaring proto-shaped types (AGENTS.md); annotate deliberate exceptions with // parallel-type-allowed:. Offenders: ${evidence.parallelTypeDeclarations.join(", ")}`,
		passes: (evidence) => evidence.parallelTypeDeclarations.length === 0,
	},
];

export function foreignLockfileProblems(files) {
	const problems = [];
	for (const file of unique(files.map(normalizePath))) {
		if (
			/(^|\/)(package-lock\.json|yarn\.lock)$/u.test(file) ||
			(file.endsWith("/pnpm-lock.yaml") && file !== "pnpm-lock.yaml")
		) {
			problems.push({
				code: "single-lockfile",
				message:
					"pnpm workspace allows only the root pnpm-lock.yaml; remove nested or npm/yarn lockfiles",
				packageRoot: file,
			});
		}
	}
	return problems;
}

export async function checkArchitectureGuardrails({
	root = process.cwd(),
	files,
} = {}) {
	const normalizedFiles = unique((files ?? []).map(normalizePath));
	const candidateRoots = implementationPackageRoots(normalizedFiles).filter(
		(packageRoot) => isWorkspacePackageRoot(root, packageRoot),
	);
	const packageRoots = [];
	const problems = foreignLockfileProblems(normalizedFiles);
	const { baseline, problems: baselineProblems } = guardrailBaseline(root);
	problems.push(...baselineProblems);

	const isBaselined = (code, packageRoot) =>
		(baseline[code] ?? []).includes(packageRoot);
	const staleBaselineProblem = (code, packageRoot) => ({
		code: "stale-guardrail-baseline",
		message: `${code} now passes; remove ${packageRoot} from ${GUARDRAIL_BASELINE_PATH}.`,
		packageRoot,
	});

	for (const packageRoot of candidateRoots) {
		const evidence = await collectEvidence(root, packageRoot);
		if (evidence.isDependencyOnlyTool) continue;
		packageRoots.push(packageRoot);
		for (const check of checksFor(packageRoot)) {
			const passes = check.passes(evidence);
			if (passes && isBaselined(check.code, packageRoot)) {
				problems.push(staleBaselineProblem(check.code, packageRoot));
			}
			if (!passes && !isBaselined(check.code, packageRoot)) {
				problems.push({
					code: check.code,
					message:
						Object.prototype.toString.call(check.message) ===
						"[object Function]"
							? check.message(evidence)
							: check.message,
					packageRoot,
				});
			}
		}
	}

	const baselineOnlyRoots = unique(Object.values(baseline).flat()).filter(
		(packageRoot) => !packageRoots.includes(packageRoot),
	);
	for (const packageRoot of baselineOnlyRoots) {
		const evidence = await collectEvidence(root, packageRoot);
		if (!evidence.hasImplementationFiles) {
			problems.push({
				code: "missing-baseline-root",
				message: `${packageRoot} has no implementation files; remove it from ${GUARDRAIL_BASELINE_PATH}.`,
				packageRoot,
			});
			continue;
		}
		for (const [code, baselinedRoots] of Object.entries(baseline)) {
			if (!baselinedRoots.includes(packageRoot)) continue;
			const check = checksFor(packageRoot).find(
				(candidate) => candidate.code === code,
			);
			if (!check || check.passes(evidence)) {
				problems.push(staleBaselineProblem(code, packageRoot));
			}
		}
	}

	return { packageRoots, problems };
}

function checksFor(packageRoot) {
	return isProductionPackageRoot(packageRoot)
		? [...REQUIRED_CHECKS, ...PRODUCTION_CHECKS]
		: REQUIRED_CHECKS;
}

const GUARDRAIL_BASELINE_PATH =
	"scripts/checks/architecture-guardrails-baseline.json";

function guardrailBaseline(root) {
	const baselineFile = path.join(root, ...GUARDRAIL_BASELINE_PATH.split("/"));
	if (!existsSync(baselineFile)) return { baseline: {}, problems: [] };
	const invalid = (reason) => ({
		baseline: {},
		problems: [
			{
				code: "invalid-guardrail-baseline",
				message: `${GUARDRAIL_BASELINE_PATH} ${reason}`,
				packageRoot: GUARDRAIL_BASELINE_PATH,
			},
		],
	});
	let baseline;
	try {
		baseline = JSON.parse(readFileSync(baselineFile, "utf8"));
	} catch (error) {
		return invalid(`cannot be read as JSON: ${error.message}`);
	}
	if (Object.prototype.toString.call(baseline) !== "[object Object]") {
		return invalid("must be an object mapping check codes to package roots.");
	}
	const knownCodes = new Set(
		[...REQUIRED_CHECKS, ...PRODUCTION_CHECKS].map((check) => check.code),
	);
	for (const [code, packageRoots] of Object.entries(baseline)) {
		if (!knownCodes.has(code)) {
			return invalid(`names unknown check code ${code}.`);
		}
		if (
			!Array.isArray(packageRoots) ||
			!packageRoots.every(
				(packageRoot) =>
					Object.prototype.toString.call(packageRoot) === "[object String]",
			)
		) {
			return invalid(`must list package roots as strings under ${code}.`);
		}
	}
	return { baseline, problems: [] };
}

export function implementationPackageRoots(files) {
	const roots = [];

	for (const file of files) {
		const normalized = normalizePath(file);
		if (!isImplementationFile(normalized)) continue;
		const root = implementationPackageRoot(normalized);
		if (!root) continue;
		roots.push(root);
	}

	return unique(roots);
}

async function collectEvidence(root, packageRoot) {
	const absolutePackageRoot = path.join(root, ...packageRoot.split("/"));
	const files = existsSync(absolutePackageRoot)
		? await listFiles(absolutePackageRoot, absolutePackageRoot)
		: [];
	const isDependencyOnlyTool =
		packageRoot.startsWith("tools/") &&
		files
			.filter((file) => !DOC_ONLY_EXTENSIONS.has(path.extname(file)))
			.join() === "package.json" &&
		isDependencyOnlyToolManifest(
			await readFile(path.join(absolutePackageRoot, "package.json"), "utf8"),
		);
	const sourceTokens = [];
	const dataModelNames = [];
	const typeScriptSources = [];
	const protoTypes = new Set();
	const cueTexts = [];
	let hasPactContract = false;
	let hasProtobufDefinition = false;
	let hasDataModelsProto = false;
	let hasDataModelsCue = false;
	let hasMisplacedDataModel = false;
	let hasContractsPact = false;
	let hasRawInput = false;

	for (const file of files) {
		const normalized = normalizePath(file);
		const ext = path.extname(file).toLowerCase();

		if (
			/\.pact\.json$/i.test(normalized) ||
			/(^|\/)pacts?\//i.test(normalized)
		) {
			hasPactContract =
				hasPactContract ||
				(await isPactContract(path.join(absolutePackageRoot, file)));
		}
		if (ext === ".proto") {
			hasProtobufDefinition = true;
			for (const typeName of protoTypeNames(
				await readFile(path.join(absolutePackageRoot, file), "utf8"),
			)) {
				protoTypes.add(typeName);
			}
		}
		if (ext === ".cue") {
			cueTexts.push(
				await readFile(path.join(absolutePackageRoot, file), "utf8"),
			);
		}
		if (ext === ".proto" || ext === ".cue") {
			if (normalized.startsWith("data-models/")) {
				if (ext === ".proto") hasDataModelsProto = true;
				if (ext === ".cue") hasDataModelsCue = true;
			} else {
				hasMisplacedDataModel = true;
			}
		}
		if (
			normalized.startsWith("contracts/") &&
			normalized.toLowerCase().endsWith(".pact.json")
		) {
			hasContractsPact =
				hasContractsPact ||
				(await isPactContract(path.join(absolutePackageRoot, file)));
		}

		if (
			SOURCE_EXTENSIONS.has(ext) &&
			!/(^|\/)_generated(\/|$)/.test(normalized)
		) {
			const contents = await readFile(
				path.join(absolutePackageRoot, file),
				"utf8",
			);
			if (!TEST_SOURCE_PATH.test(normalized)) {
				const isScript = SCRIPT_EXTENSIONS.has(ext);
				const tokens = isScript
					? scriptTokens(contents, ext)
					: dataModelTokens(contents);
				sourceTokens.push(tokens);
				if (isScript) {
					hasRawInput = hasRawInput || takesRawInput(tokens);
				} else {
					dataModelNames.push(...dataModelDeclarations(contents));
				}
			}
			if (ext === ".ts" && normalized.startsWith("src/")) {
				typeScriptSources.push({ file: normalized, contents });
			}
		}
	}

	const declarations = sourceTokens.flatMap(declaredNames);
	declarations.push(
		...dataModelNames.map((name) => ({ name, isType: true, isValue: false })),
	);
	const sourceWords = identifierWords(
		sourceTokens.flat().filter((token) => IDENTIFIER.test(token)),
	);
	const combinedCueText = cueTexts.join("\n");
	const declaresName = (pattern, accepts = () => true) =>
		declarations.some(
			(declaration) =>
				accepts(declaration) &&
				pattern.test(identifierWords([declaration.name])),
		);

	return {
		isDependencyOnlyTool,
		hasImplementationFiles: files.some((file) =>
			isImplementationFile(normalizePath(file)),
		),
		hasPactContract,
		hasProtobufDefinition,
		hasCueConstraints:
			protoTypes.size > 0 &&
			[...protoTypes].every((typeName) =>
				cueDefinesType(combinedCueText, typeName),
			),
		hasParseDerivedTypes:
			!hasRawInput ||
			declaresName(PARSER_NAME_WORDS, (declaration) => declaration.isValue) ||
			sourceTokens.some(declaresBrandedType),
		hasEventArchitecture:
			!EVENT_STORE_WORDS.test(sourceWords) ||
			(declaresName(
				EVENT_TYPE_WORDS,
				(declaration) =>
					declaration.isType &&
					!STORE_WORDS.test(identifierWords([declaration.name])),
			) &&
				declaresName(READ_SIDE_NAME_WORDS)),
		hasDataModelsProto,
		hasDataModelsCue,
		hasMisplacedDataModel,
		hasContractsPact,
		parallelTypeDeclarations: parallelTypeDeclarations(
			typeScriptSources,
			protoTypes,
		),
	};
}

function isDependencyOnlyToolManifest(contents) {
	const manifest = JSON.parse(contents);
	const keys = new Set([
		"name",
		"license",
		"private",
		"type",
		"devDependencies",
	]);
	return (
		manifest.private === true &&
		Object.keys(manifest.devDependencies ?? {}).length > 0 &&
		Object.keys(manifest).every((key) => keys.has(key))
	);
}

const LITERAL_KINDS = new Set([
	ts.SyntaxKind.StringLiteral,
	ts.SyntaxKind.NoSubstitutionTemplateLiteral,
	ts.SyntaxKind.TemplateHead,
	ts.SyntaxKind.TemplateMiddle,
	ts.SyntaxKind.TemplateTail,
	ts.SyntaxKind.RegularExpressionLiteral,
	ts.SyntaxKind.JsxText,
]);

const EXPRESSION_END_KINDS = new Set([
	ts.SyntaxKind.Identifier,
	ts.SyntaxKind.PrivateIdentifier,
	ts.SyntaxKind.NumericLiteral,
	ts.SyntaxKind.BigIntLiteral,
	ts.SyntaxKind.StringLiteral,
	ts.SyntaxKind.NoSubstitutionTemplateLiteral,
	ts.SyntaxKind.TemplateTail,
	ts.SyntaxKind.RegularExpressionLiteral,
	ts.SyntaxKind.CloseParenToken,
	ts.SyntaxKind.CloseBracketToken,
	ts.SyntaxKind.CloseBraceToken,
	ts.SyntaxKind.PlusPlusToken,
	ts.SyntaxKind.MinusMinusToken,
	ts.SyntaxKind.ThisKeyword,
	ts.SyntaxKind.SuperKeyword,
	ts.SyntaxKind.TrueKeyword,
	ts.SyntaxKind.FalseKeyword,
	ts.SyntaxKind.NullKeyword,
]);

function endsExpression(kind) {
	return (
		EXPRESSION_END_KINDS.has(kind) ||
		(kind >= ts.SyntaxKind.FirstContextualKeyword &&
			kind <= ts.SyntaxKind.LastContextualKeyword)
	);
}

function scriptTokens(contents, ext) {
	const scanner = ts.createScanner(
		ts.ScriptTarget.Latest,
		true,
		JSX_EXTENSIONS.has(ext)
			? ts.LanguageVariant.JSX
			: ts.LanguageVariant.Standard,
		contents,
	);
	const tokens = [];
	const templateBraceDepths = [];
	let braceDepth = 0;
	let previousKind;
	for (
		let kind = scanner.scan();
		kind !== ts.SyntaxKind.EndOfFileToken;
		kind = scanner.scan()
	) {
		if (
			(kind === ts.SyntaxKind.SlashToken ||
				kind === ts.SyntaxKind.SlashEqualsToken) &&
			!endsExpression(previousKind)
		) {
			kind = scanner.reScanSlashToken();
		} else if (kind === ts.SyntaxKind.OpenBraceToken) {
			braceDepth += 1;
		} else if (kind === ts.SyntaxKind.CloseBraceToken) {
			if (templateBraceDepths.at(-1) === braceDepth) {
				kind = scanner.reScanTemplateToken(false);
				if (kind === ts.SyntaxKind.TemplateTail) templateBraceDepths.pop();
			} else {
				braceDepth -= 1;
			}
		}
		if (kind === ts.SyntaxKind.TemplateHead) {
			templateBraceDepths.push(braceDepth);
		}
		previousKind = kind;
		tokens.push(
			LITERAL_KINDS.has(kind) ? LITERAL_PLACEHOLDER : scanner.getTokenText(),
		);
	}
	return tokens;
}

function withoutDataModelComments(contents) {
	return contents
		.replace(/\/\*[\s\S]*?\*\//gu, " ")
		.replace(/\/\/[^\n]*/gu, " ");
}

function dataModelTokens(contents) {
	return (
		withoutDataModelComments(contents)
			.replace(/"(?:\\.|[^"\\\n])*"/gu, LITERAL_PLACEHOLDER)
			.match(/[A-Za-z_$#][\w$]*|[^\s\w]/gu) ?? []
	);
}

function dataModelDeclarations(contents) {
	return [
		...withoutDataModelComments(contents).matchAll(DATA_MODEL_DECLARATION),
	].map((match) => match[1] ?? match[2]);
}

function takesRawInput(tokens) {
	return tokens.some(
		(token, index) =>
			token === "unknown" ||
			(token === "JSON" &&
				tokens[index + 1] === "." &&
				tokens[index + 2] === "parse") ||
			(token === "." &&
				tokens[index + 1] === "json" &&
				tokens[index + 2] === "("),
	);
}

function declaredNames(tokens) {
	const declarations = [];
	const declare = (name, isType) =>
		declarations.push({ name, isType, isValue: !isType });
	for (const [index, token] of tokens.entries()) {
		const next = tokens[index + 1];
		if (
			VALUE_DECLARATION_KEYWORDS.has(token) ||
			TYPE_DECLARATION_KEYWORDS.has(token)
		) {
			const nameIndex = next === "*" ? index + 2 : index + 1;
			const name = tokens[nameIndex] ?? "";
			const constructsObject =
				tokens[nameIndex + 1] === "=" && tokens[nameIndex + 2] === "new";
			if (IDENTIFIER.test(name) && !constructsObject) {
				declare(name, TYPE_DECLARATION_KEYWORDS.has(token));
			}
		} else if (
			token === "type" &&
			IDENTIFIER.test(next ?? "") &&
			(tokens[index + 2] === "=" || tokens[index + 2] === "<")
		) {
			declare(next, true);
		} else if (declaresMember(tokens, index)) {
			declare(token, false);
		}
	}
	return declarations;
}

function declaresMember(tokens, index) {
	const previous = tokens[index - 1];
	const next = tokens[index + 1];
	if (!IDENTIFIER.test(tokens[index])) return false;
	if (METHOD_PRECEDERS.has(previous) && next === "(") {
		const after = tokens[closingParenIndex(tokens, index + 1) + 1];
		return after === "{" || after === ":";
	}
	if (CLASS_FIELD_MODIFIERS.has(previous) && next === "=") return true;
	return (
		(previous === "{" || previous === ",") &&
		next === ":" &&
		FUNCTION_VALUE_STARTS.has(tokens[index + 2])
	);
}

function closingParenIndex(tokens, openIndex) {
	let depth = 0;
	for (let index = openIndex; index < tokens.length; index += 1) {
		if (tokens[index] === "(") depth += 1;
		if (tokens[index] === ")") depth -= 1;
		if (depth === 0) return index;
	}
	return tokens.length;
}

function declaresBrandedType(tokens) {
	return tokens.some((token, index) => {
		const next = tokens[index + 1];
		const memberIndex =
			tokens[index + 2] === "readonly" ? index + 3 : index + 2;
		const member = tokens[memberIndex] ?? "";
		const computedMember = tokens[memberIndex + 1] ?? "";
		return (
			(token === "unique" && next === "symbol") ||
			/^_+brand$/iu.test(token) ||
			(token === "&" &&
				next === "{" &&
				(BRAND_PROPERTY.test(member) ||
					(member === "[" &&
						/ brand /u.test(identifierWords([computedMember]))))) ||
			((token === "Brand" || token === "Branded") && next === "<") ||
			(token === "Brand" &&
				next === "." &&
				tokens[index + 2] === "Brand" &&
				tokens[index + 3] === "<") ||
			(token === "z" &&
				next === "." &&
				(tokens[index + 2] === "infer" || tokens[index + 2] === "output") &&
				tokens[index + 3] === "<") ||
			(token === "Schema" &&
				next === "." &&
				tokens[index + 2] === "Type" &&
				tokens[index + 3] === "<") ||
			(token === "typeof" &&
				IDENTIFIER.test(next ?? "") &&
				tokens[index + 2] === "." &&
				tokens[index + 3] === "Type")
		);
	});
}

function identifierWords(identifiers) {
	const words = identifiers.map((identifier) =>
		identifier
			.replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
			.replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
			.replace(/[_$#-]+/gu, " "),
	);
	return ` ${words.join(" ").toLowerCase().replace(/\s+/gu, " ").trim()} `;
}

const PARALLEL_TYPE_MARKERS = ["domain-view:", "parallel-type-allowed:"];

function hasMarkerAbove(lines, index, marker) {
	if ((lines[index] ?? "").includes(marker)) return true;
	for (let above = index - 1; above >= 0; above -= 1) {
		const text = (lines[above] ?? "").trim();
		const isComment =
			text.startsWith("//") ||
			text.startsWith("*") ||
			text.startsWith("/*") ||
			text.endsWith("*/");
		if (!isComment) return false;
		if (text.includes(marker)) return true;
	}
	return false;
}
function parallelTypeDeclarations(typeScriptSources, protoTypes) {
	if (protoTypes.size === 0) return [];
	const offenders = [];
	for (const { file, contents } of typeScriptSources) {
		const lines = contents.split(/\r?\n/u);
		for (const [index, line] of lines.entries()) {
			const match = line.match(
				/^\s*(?:export\s+)?(?:interface\s+([A-Za-z_$][\w$]*)[\s<{]|type\s+([A-Za-z_$][\w$]*)(?:<[^>]*>)?\s*=\s*\{)/u,
			);
			const name = match?.[1] ?? match?.[2];
			if (!name || !protoTypes.has(name)) continue;
			if (
				PARALLEL_TYPE_MARKERS.some((marker) =>
					hasMarkerAbove(lines, index, marker),
				)
			) {
				continue;
			}
			offenders.push(`${file}:${index + 1} ${name}`);
		}
	}
	return offenders;
}

function protoTypeNames(content) {
	const withoutComments = content
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.replace(/\/\/[^\n]*/g, " ");
	return [
		...withoutComments.matchAll(
			/\b(?:message|enum)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g,
		),
	].map((match) => match[1]);
}

function cueDefinesType(content, typeName) {
	const escaped = escapeRegExp(typeName);
	return new RegExp(`(^|\\n)\\s*#?${escaped}\\s*:`, "m").test(content);
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function isPactContract(file) {
	if (!/\.pact\.json$/i.test(file)) return false;

	try {
		const pact = JSON.parse(await readFile(file, "utf8"));
		return Boolean(
			pact.consumer && pact.provider && Array.isArray(pact.interactions),
		);
	} catch {
		return false;
	}
}

async function listFiles(base, current) {
	const entries = await readdir(current, { withFileTypes: true });
	const files = [];

	for (const entry of entries) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;

		const absolute = path.join(current, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await listFiles(base, absolute)));
		} else if (entry.isFile()) {
			files.push(path.relative(base, absolute));
		}
	}

	return files;
}

function changedFiles(args) {
	const baseArg = [...args].find((arg) => arg.startsWith("--base="));
	const base =
		baseArg?.slice("--base=".length) ?? process.env.HOBO_ARCHITECTURE_BASE;

	if (args.has("--all")) {
		return split(git(["ls-files", "packages", "apps", "tools", "examples"]));
	}

	if (args.has("--staged")) {
		return split(
			git(["diff", "--cached", "--name-only", "--diff-filter=ACMR"]),
		);
	}

	if (base) {
		return split(
			git(["diff", "--name-only", "--diff-filter=ACMR", `${base}...HEAD`]),
		);
	}

	return unique([
		...split(git(["diff", "--name-only", "--diff-filter=ACMR", "HEAD"])),
		...split(git(["ls-files", "--others", "--exclude-standard"])),
	]);
}

function git(args) {
	return execFileSync("git", args, {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
	}).trim();
}

function implementationPackageRoot(file) {
	const parts = normalizePath(file).split("/");
	let depth = PRODUCTION_PACKAGE_DEPTH.get(parts[0]);
	if (parts[0] === "packages") {
		if (parts[1] === "internal") depth = parts[2] === PROVIDERS_FAMILY ? 5 : 4;
		else if (["core", "sdk", "platform-sdk", "engine"].includes(parts[1]))
			depth = 2;
		else if (parts[1] === PROVIDERS_FAMILY) depth = 4;
	}
	if (depth === undefined) return undefined;
	return parts.length > depth ? parts.slice(0, depth).join("/") : undefined;
}

function split(output) {
	return output ? output.split(/\r?\n/).map(normalizePath) : [];
}

function isImplementationFile(file) {
	const ext = path.extname(file).toLowerCase();
	if (DOC_ONLY_EXTENSIONS.has(ext)) return false;

	const basename = path.basename(file);
	if (
		basename === "package.json" ||
		basename === "pnpm-lock.yaml" ||
		basename === "pnpm-workspace.yaml"
	)
		return true;

	return IMPLEMENTATION_EXTENSIONS.has(ext);
}

function normalizePath(file) {
	return file.split(path.sep).join("/");
}

function unique(values) {
	return [...new Set(values)];
}

function formatProblems(problems) {
	const lines = [
		"HoBo architecture guardrails failed for changed implementation packages.",
		"Each changed package must provide PACT, protobuf, CUE, parse-don't-validate, and event architecture evidence before CI.",
	];

	for (const problem of problems) {
		lines.push(
			`- ${problem.packageRoot}: ${problem.code} - ${problem.message}`,
		);
	}

	return lines.join("\n");
}

function trackedForeignLockfiles() {
	return split(git(["ls-files"])).filter((file) => {
		const normalized = normalizePath(file);
		return (
			/(^|\/)(package-lock\.json|yarn\.lock)$/u.test(normalized) ||
			(normalized.endsWith("/pnpm-lock.yaml") &&
				normalized !== "pnpm-lock.yaml")
		);
	});
}

async function main() {
	const args = new Set(process.argv.slice(2));
	const files = unique([...changedFiles(args), ...trackedForeignLockfiles()]);
	const result = await checkArchitectureGuardrails({ files });

	if (result.problems.length > 0) {
		console.error(formatProblems(result.problems));
		process.exit(1);
	}

	console.log(
		result.packageRoots.length > 0
			? `Architecture guardrails OK: ${result.packageRoots.length} changed implementation package(s).`
			: "Architecture guardrails OK: no changed implementation packages.",
	);
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
	await main();
}
