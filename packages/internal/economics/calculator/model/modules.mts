import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "./bind.mts";

function imports(file: ts.SourceFile, runtime: boolean) {
	const dependencies = new Set<string>();
	function visit(node: ts.Node) {
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
			const specifier = node.moduleSpecifier;
			if (specifier) {
				ok(ts.isStringLiteral(specifier));
				if (
					!(ts.isImportDeclaration(node)
						? node.importClause?.isTypeOnly
						: node.isTypeOnly)
				)
					dependencies.add(specifier.text);
			}
		}
		if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword
		) {
			ok(!runtime, "dynamic runtime import");
			const target = node.arguments[0];
			ok(target && ts.isStringLiteral(target));
			dependencies.add(target.text);
		}
		ts.forEachChild(node, visit);
	}
	visit(file);
	return dependencies;
}

export function verifyModules(
	root: URL,
	generated: ReadonlySet<string>,
	surface: string,
	external: Record<string, URL> = {},
) {
	const read = (url: URL) => readFileSync(url, "utf8");
	const manifest = JSON.parse(read(new URL("package.json", root)));
	deepStrictEqual(manifest.exports, {
		".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
	});
	strictEqual(manifest.type, "module");
	const entry = new URL(manifest.exports["."].default, root);
	const expected = parse(surface);
	const compare = (body: string) => bind(expected, parse(body), new Map());
	compare(read(entry));
	const first = expected.statements[0];
	ok(first && ts.isExportDeclaration(first));
	for (const mutation of [
		surface.slice(first.end),
		surface + 'export * from "./unverified.js";',
	])
		throws(() => compare(mutation), { name: "AssertionError" });
	throws(() =>
		compare(surface.replace(/from "[^"]+"/, 'from "./unverified.js"')),
	);
	throws(
		() => imports(parse('import("./late.js")'), true),
		/dynamic runtime import/,
	);
	const checked = new Set<string>();
	const proofs = new Set<string>();
	for (const command of manifest.scripts.verify.split(" && ")) {
		const target = /^node (model\/[\w-]+\.mts)$/.exec(command)?.[1];
		ok(target, command);
		proofs.add(new URL(target, root).href);
	}
	for (const href of proofs) {
		const file = parse(read(new URL(href)));
		for (const target of imports(file, false)) {
			if (target.startsWith("./") && target.endsWith(".mts"))
				proofs.add(new URL(target, href).href);
		}
		function collect(node: ts.Node) {
			if (
				(ts.isCallExpression(node) && node.expression.getText() === "read") ||
				(ts.isNewExpression(node) && node.expression.getText() === "URL")
			) {
				const path = node.arguments?.[0];
				if (
					path &&
					ts.isStringLiteral(path) &&
					/^\.\.\/dist\/[\w-]+\.js$/.test(path.text)
				)
					checked.add(new URL(path.text, href).href);
			}
			ts.forEachChild(node, collect);
		}
		collect(file);
	}
	for (const input of generated) checked.add(input);
	const runtime = new Set([entry.href]);
	const linked = new Set<string>();
	for (const href of runtime) {
		for (const target of imports(parse(read(new URL(href))), true)) {
			if (target.startsWith(".")) runtime.add(new URL(target, href).href);
			else {
				const destination = external[target];
				ok(destination, target);
				strictEqual(
					realpathSync(new URL(`node_modules/${target}`, root)),
					realpathSync(destination),
				);
				linked.add(target);
			}
		}
	}
	runtime.delete(entry.href);
	deepStrictEqual(linked, new Set(Object.keys(external)));
	deepStrictEqual(runtime, checked);
	console.log(
		manifest.name,
		runtime.size,
		"reachable modules matched to verification inputs",
	);
}
