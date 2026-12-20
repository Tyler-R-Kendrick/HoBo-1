import { readFileSync } from "node:fs";
import {
	createRequire,
	registerHooks,
	stripTypeScriptTypes,
} from "node:module";
import { fileURLToPath } from "node:url";

const JAVASCRIPT_EXTENSION = /\.([mc]?)js$/u;
const TYPESCRIPT_EXTENSION = /\.[mc]?ts$/u;
const REGISTERED = Symbol.for("hobo.typescript-loader");

function isRelative(specifier: string): boolean {
	return (
		specifier.startsWith(".") ||
		specifier.startsWith("/") ||
		specifier.startsWith("file:")
	);
}

function typescriptSpecifier(specifier: string): string | undefined {
	const match = JAVASCRIPT_EXTENSION.exec(specifier);
	if (!match || !isRelative(specifier)) return undefined;
	return `${specifier.slice(0, match.index)}.${match[1]}ts`;
}

function isTypeScriptFile(url: string): boolean {
	if (!url.startsWith("file:")) return false;
	return TYPESCRIPT_EXTENSION.test(new URL(url).pathname);
}

const DECORATOR = /^[\t ]*@[A-Za-z_$]|\b(?:export|default)\s+@[A-Za-z_$]/mu;

type EsbuildTransform = (
	source: string,
	options: {
		loader: "ts";
		format: "cjs" | "esm";
		sourcefile: string;
		supported: { decorators: boolean };
	},
) => { code: string };

let lowerDecorators: EsbuildTransform | undefined;

type OxcTransform = typeof import("oxc-transform").transformSync;

let stripTypeScript: OxcTransform | null | undefined;

function stripTypes(file: string, source: string, format: string): string {
	if (DECORATOR.test(source)) {
		lowerDecorators ??= (
			createRequire(import.meta.url)("esbuild") as {
				transformSync: EsbuildTransform;
			}
		).transformSync;
		return lowerDecorators(source, {
			loader: "ts",
			format: format === "commonjs" ? "cjs" : "esm",
			sourcefile: file,
			supported: { decorators: false },
		}).code;
	}
	if (stripTypeScript === undefined) {
		try {
			stripTypeScript = (
				createRequire(import.meta.url)("oxc-transform") as {
					transformSync: OxcTransform;
				}
			).transformSync;
		} catch {
			stripTypeScript = null;
		}
	}
	if (stripTypeScript === null) {
		return stripTypeScriptTypes(source, { mode: "transform" });
	}
	const result = stripTypeScript(file, source, {
		typescript: { onlyRemoveTypeImports: true },
	});
	const [error] = result.errors;
	if (error) throw new SyntaxError(`${file}: ${error.message}`);
	return result.code;
}

const scope = globalThis as { [REGISTERED]?: true };
if (scope[REGISTERED] !== true) {
	scope[REGISTERED] = true;
	registerHooks({
		resolve(specifier, context, nextResolve) {
			try {
				return nextResolve(specifier, context);
			} catch (error) {
				const fallback = typescriptSpecifier(specifier);
				const missing =
					error instanceof Error &&
					"code" in error &&
					error.code === "ERR_MODULE_NOT_FOUND";
				if (!missing || fallback === undefined) throw error;
				return nextResolve(fallback, context);
			}
		},
		load(url, context, nextLoad) {
			if (!isTypeScriptFile(url)) return nextLoad(url, context);
			const file = fileURLToPath(url);
			const format =
				context.format === "commonjs-typescript" ? "commonjs" : "module";
			return {
				format,
				source: stripTypes(file, readFileSync(file, "utf8"), format),
				shortCircuit: true,
			};
		},
	});
}
