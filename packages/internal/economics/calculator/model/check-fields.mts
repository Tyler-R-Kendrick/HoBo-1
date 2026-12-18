import { deepStrictEqual, ok } from "node:assert/strict";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const path = (relative: string) =>
	fileURLToPath(new URL(relative, import.meta.url));
const models = [
	"scenario",
	"verify-placement",
	"terms",
	"verify-commercial",
	"verify-comparison",
].map((name) => path(`./${name}.mts`));
const declarations = path("../dist/_generated/cue/data_models/types.d.ts");
const program = ts.createProgram([...models, declarations], {
	types: ["node"],
	module: ts.ModuleKind.NodeNext,
	target: ts.ScriptTarget.ES2022,
	strict: true,
	skipLibCheck: true,
	noEmit: true,
	allowImportingTsExtensions: true,
	noUncheckedIndexedAccess: true,
});
for (const d of ts.getPreEmitDiagnostics(program))
	throw new Error(ts.flattenDiagnosticMessageText(d.messageText, " "));
const checker = program.getTypeChecker();
const schema = program.getSourceFile(declarations);
ok(schema);
const pending = new Set<string>();
for (const type of schema.statements) {
	if (!ts.isInterfaceDeclaration(type) || type.name.text === "CueDefinitions")
		continue;
	for (const property of type.members) {
		ok(ts.isPropertySignature(property));
		pending.add(`${type.name.text}.${property.name.getText(schema)}`);
	}
}
function scan(node: ts.Node) {
	if (ts.isIdentifier(node)) {
		for (const decl of checker.getSymbolAtLocation(node)?.declarations ?? []) {
			if (
				ts.isPropertySignature(decl) &&
				ts.isInterfaceDeclaration(decl.parent) &&
				decl.getSourceFile() === schema
			)
				pending.delete(`${decl.parent.name.text}.${decl.name.getText(schema)}`);
		}
	}
	ts.forEachChild(node, scan);
}
for (const model of models) {
	const file = program.getSourceFile(model);
	ok(file);
	scan(file);
}
deepStrictEqual([...pending].sort(), []);
