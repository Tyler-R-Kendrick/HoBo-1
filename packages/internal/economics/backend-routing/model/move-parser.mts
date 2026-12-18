import { ok, strictEqual } from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import { bind, parse } from "../../calculator/model/bind.mts";
import { verifyParser } from "../../calculator/model/parser.mts";
import { verifySchemas } from "../../calculator/model/schema.mts";

const file = (path: string) => new URL(path, import.meta.url);
ok(existsSync(file("../data-models/approved_move.cue")));
const index = parse(readFileSync(file("../dist/index.js"), "utf8"));
const exports = index.statements.filter(
	(s) =>
		ts.isExportDeclaration(s) &&
		s.moduleSpecifier?.getText() === '"./approved-move.js"',
);
strictEqual(exports.length, 1);
ok(existsSync(file("../src/approved-move.ts")));
const expected = parse(
	'export {moveAuthorization,openApprovedGateway,routeEndpointDigest,} from "./approved-move.js";',
).statements[0];
const actual = exports[0];
ok(expected && actual);
bind(expected, actual, new Map());
const root = file("../dist/_generated/cue/");
verifyParser(
	root,
	[
		"MoveCandidate",
		"MoveSnapshot",
		"ApprovedMove",
		"MoveDigest",
		"MoveInt",
		"MoveId",
	],
	"approved_move",
);
verifySchemas(root, "approved_move.cue", "approved_move");
