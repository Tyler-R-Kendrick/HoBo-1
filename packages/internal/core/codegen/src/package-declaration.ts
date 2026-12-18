import { dirname, join, relative, resolve, sep } from "node:path";
import type ts from "typescript";
import { typescript } from "./lazy-typescript.js";

export function packageDeclaration(
	content: string,
	source: string,
	generatedRoot: string,
	entryNames: readonly string[],
): string {
	const parsed = typescript.createSourceFile(
		source,
		content,
		typescript.ScriptTarget.Latest,
		true,
	);
	const edits: { start: number; end: number; value: string }[] = [];
	const visit = (node: ts.Node): void => {
		let literal: ts.Node | undefined;
		if (
			typescript.isImportDeclaration(node) ||
			typescript.isExportDeclaration(node)
		)
			literal = node.moduleSpecifier;
		else if (typescript.isExternalModuleReference(node))
			literal = node.expression;
		else if (
			typescript.isImportTypeNode(node) &&
			typescript.isLiteralTypeNode(node.argument)
		)
			literal = node.argument.literal;
		if (
			literal &&
			typescript.isStringLiteralLike(literal) &&
			literal.text.startsWith(".")
		) {
			const target = resolve(dirname(source), literal.text);
			const entry = entryNames.find(
				(name) =>
					target === join(generatedRoot, `${name}.js`) ||
					target === join(generatedRoot, `${name}.mjs`),
			);
			if (entry) {
				const path = relative(
					dirname(source),
					join(generatedRoot, `${entry}.mjs`),
				)
					.split(sep)
					.join("/");
				edits.push({
					start: literal.getStart(parsed),
					end: literal.getEnd(),
					value: JSON.stringify(path.startsWith(".") ? path : `./${path}`),
				});
			}
		}
		typescript.forEachChild(node, visit);
	};
	visit(parsed);
	let output = content;
	for (const edit of edits.sort((left, right) => right.start - left.start))
		output = output.slice(0, edit.start) + edit.value + output.slice(edit.end);
	return output;
}
