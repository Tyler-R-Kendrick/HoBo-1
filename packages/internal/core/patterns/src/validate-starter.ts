import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
	type CliStarterId,
	isCliStarterId,
	renderCliStarterFiles,
} from "./starters.js";
export async function validateScaffoldProject(projectDir: string) {
	let template: CliStarterId;
	try {
		const bindleRaw: { template?: unknown } = JSON.parse(
			await readFile(path.join(projectDir, "hobo.bindle.json"), "utf8"),
		);
		const id = String(bindleRaw.template ?? "");
		if (!isCliStarterId(id)) throw new Error("Unknown starter");
		template = id;
	} catch {
		return {
			ok: false,
			missing: ["hobo.bindle.json"],
			canRunHoboDev: false,
			typecheck: { status: "fail", reason: "missing scaffold files" },
			tests: { status: "fail", reason: "missing scaffold files" },
		};
	}
	const expected = renderCliStarterFiles({
		name: "validate",
		template,
	});
	const missing: string[] = [];
	for (const relativePath of expected.keys()) {
		try {
			await stat(path.join(projectDir, relativePath));
		} catch {
			missing.push(relativePath);
		}
	}

	if (missing.length > 0) {
		return {
			ok: false,
			missing,
			canRunHoboDev: false,
			typecheck: { status: "fail", reason: "missing scaffold files" },
			tests: { status: "fail", reason: "missing scaffold files" },
		};
	}

	const packageJson: {
		scripts?: Record<string, string>;
	} = JSON.parse(await readFile(path.join(projectDir, "package.json"), "utf8"));
	const bindle = { template };
	const app = await readFile(path.join(projectDir, "app.ts"), "utf8");
	const appTest = await readFile(path.join(projectDir, "app.test.ts"), "utf8");
	const generated = await readFile(
		path.join(projectDir, "src/_generated/index.ts"),
		"utf8",
	);
	const declarations = await readFile(
		path.join(projectDir, "src/_generated/hobo.d.ts"),
		"utf8",
	);
	const gitignore = await readFile(path.join(projectDir, ".gitignore"), "utf8");

	const violations: string[] = [];
	if (packageJson.scripts?.dev !== "hobo dev") {
		violations.push("package.json must expose hobo dev");
	}
	if (
		packageJson.scripts?.test !== "node --test" &&
		!packageJson.scripts?.test?.includes("--test app.test.ts")
	) {
		violations.push("package.json must expose node --test");
	}
	if (packageJson.scripts?.typecheck !== "tsc --noEmit") {
		violations.push("package.json must expose tsc --noEmit");
	}
	if (!app.includes(`template: "${bindle.template}"`)) {
		violations.push("app.ts must pin the selected template");
	}
	if (!app.includes("export const api = hobo.api")) {
		violations.push("app.ts must export an api handler");
	}
	if (!app.includes("export const resource = hobo.resource")) {
		violations.push("app.ts must export a resource");
	}
	if (!app.includes('from "./src/_generated/index.ts"')) {
		violations.push("app.ts must consume checked-in generated bindings");
	}
	if (!appTest.includes("createTestRuntime")) {
		violations.push("app.test.ts must exercise the generated test runtime");
	}
	const { default: ts } = await import("typescript");
	const generatedFile = ts.createSourceFile(
		"index.ts",
		generated,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const generatedExports = new Set(
		generatedFile.statements.flatMap((statement) => {
			const modifiers = ts.canHaveModifiers(statement)
				? ts.getModifiers(statement)
				: undefined;
			if (
				!modifiers?.some(
					(modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
				) ||
				modifiers.some(
					(modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword,
				)
			)
				return [];
			if (
				ts.isFunctionDeclaration(statement) &&
				statement.name &&
				statement.body
			)
				return [statement.name.text];
			if (ts.isVariableStatement(statement)) {
				return statement.declarationList.declarations.flatMap((declaration) =>
					ts.isIdentifier(declaration.name) &&
					declaration.initializer &&
					(ts.isArrowFunction(declaration.initializer) ||
						ts.isFunctionExpression(declaration.initializer))
						? [declaration.name.text]
						: [],
				);
			}
			return [];
		}),
	);
	const starterName = template.split(".").at(-1) ?? "";
	const storeFactory = `create${starterName.charAt(0).toUpperCase()}${starterName.slice(1)}Store`;
	for (const name of ["createHobo", "createTestRuntime", storeFactory]) {
		if (!generatedExports.has(name)) {
			violations.push(`generated bindings must export ${name}`);
		}
	}
	if (!declarations.includes('declare module "@hobo/sdk"')) {
		violations.push("declarations must seed SDK module types");
	}
	if (!/^\.hobo\/$/m.test(gitignore)) {
		violations.push(".gitignore must ignore .hobo/");
	}
	if (
		/fetch\(|registry|templateUrl|http:|https:/i.test(
			`${app}\n${generated}\n${declarations}`,
		)
	) {
		violations.push(
			"scaffold must not depend on registry-hosted or network templates",
		);
	}

	return {
		ok: violations.length === 0,
		template: bindle.template,
		canRunHoboDev: packageJson.scripts?.dev === "hobo dev",
		missing,
		violations,
		typecheck: {
			status: violations.length === 0 ? "pass" : "fail",
			mode: "static-contract",
		},
		tests: {
			status: violations.length === 0 ? "pass" : "fail",
			mode: "generated-test-runtime-contract",
		},
	};
}
