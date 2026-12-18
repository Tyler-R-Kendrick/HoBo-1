import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import {
	ApprovedMoveSchema,
	MoveCandidateSchema,
	MoveSnapshotSchema,
} from "../dist/_generated/approved_move_pb.js";
import { capture, solve, tree } from "./move-binding.mts";

capture(
	`import { createHash,verify } from "node:crypto";
import { create, fromBinary, toBinary, toJson } from "@bufbuild/protobuf";
import { openSqlite } from "@hobo/core/sqlite";
import { ApprovedMoveSchema, MoveSnapshotSchema, } from "./_generated/approved_move_pb.js";
import { parseApprovedMove,parseMoveDigest,parseMoveId,parseMoveInt,parseMoveSnapshot, } from "./_generated/cue/approved_move/parse.js";
import { selectBudgetTarget } from "./budget-target.js";
function hash(value){return createHash("sha256").update(value).digest("hex");}
export function routeEndpointDigest(url){
 const endpoint=new URL(url);
 if(endpoint.username||endpoint.password||endpoint.hash||endpoint.search||(endpoint.protocol!=="https:"&&!(endpoint.protocol==="http:"&&endpoint.hostname==="127.0.0.1")))throw new Error("Route expects a public HTTPS address");
 return hash(endpoint.href);
}`,
	tree.statements.slice(0, 8),
);
export function transitionFields(statements: readonly ts.Statement[]) {
	return capture(
		`if(selected&&route.revision===4294967295)throw new RangeError("Route revision exhausted");
const chosen=evaluated.find((item)=>item.target===selected);
function rejection(net,credits){
 if(!chosen)return recommendation.status;
 if(intent==="undo")return "not-previous-target";
 if(net>chosen.net)return "higher-net-estimate";
 if(credits<chosen.remainingCreditsMicros)return "fewer-credits-at-equal-cost";
 return "equal-cost-id-order";
}
const alternatives=evaluated.map(({target,remainingCreditsMicros,net,reasons,lost,missing})=>({
 id:target.id,monthlyEstimateMicros:net,remainingCreditsMicros,missing,lost,selected:target===selected,
 reasons:reasons.length?reasons:target===selected?[]:[rejection(net,remainingCreditsMicros)],
}));
const evidence=hash(toBinary(MoveSnapshotSchema,create(MoveSnapshotSchema,{...observed,offers,required})));
const decisionDigest=hash(JSON.stringify(["hobo.move/v1",route.workload,route.gatewayDigest,route.revision,route.changedAtMs,route.target,route.targetDigest,route.previous,route.previousDigest,evidence,intent,recommendation.status,recommendation.cause,selected?.id,alternatives,]));
const transition=selected&&recommendation.cause?{
 workload:route.workload,gatewayDigest:route.gatewayDigest,revision:$successor,
 target:selected.id,targetDigest:selected.endpointDigest,previous:route.target,previousDigest:route.targetDigest,cause:recommendation.cause,decisionDigest,
}:undefined;
return {transition,decisionDigest,status:recommendation.status,selected:selected?.id,cause:recommendation.cause,previous:route.target,revision:route.revision,alternatives,lastChangeMs:route.changedAtMs,holdMs:observed.holdMs,minimumSavingMicros:observed.minimumSavingMicros,budgetCeilingMicros:observed.budgetCeilingMicros,recovery:"Review the previous endpoint against current health and budget, then sign the undo proposal.",};`,
		statements,
	);
}
const source = readFileSync(
	new URL("../data-models/approved_move.cue", import.meta.url),
	"utf8",
);
let count = 0;
for (const schema of [
	MoveCandidateSchema,
	MoveSnapshotSchema,
	ApprovedMoveSchema,
]) {
	const def = source.split(`#${schema.name}: {`)[1]?.split("\n}")[0];
	ok(def);
	const fields = new Map(schema.fields.map((f) => [f.localName, f]));
	const lines = def.trim().split("\n");
	strictEqual(lines.length, fields.size);
	for (const line of lines) {
		const [name, value] = line.trim().split(/:\s+/);
		ok(name && value);
		const field = fields.get(name);
		ok(field, name);
		strictEqual(field.jsonName, name);
		strictEqual(field.number, ++count);
		if (value.startsWith("[")) {
			strictEqual(field.fieldKind, "list");
			if (value.includes("#MoveCandidate"))
				strictEqual(field.message, MoveCandidateSchema);
			else strictEqual(field.scalar, 9);
		} else {
			strictEqual(field.fieldKind, "scalar");
			if (value === "#MoveInt" || value === "#MoveInt & >0")
				strictEqual(field.scalar, 1);
			else if (value === "uint32 & >0") strictEqual(field.scalar, 13);
			else if (value === "bool") strictEqual(field.scalar, 8);
			else {
				ok(
					value === "#MoveId" ||
						value === "#MoveDigest" ||
						value.startsWith('"') ||
						value.startsWith("string & =~"),
				);
				strictEqual(field.scalar, 9);
			}
		}
	}
	count = 0;
}
const payload = capture(
	"export function moveAuthorization(event,expiresAtMs){return Buffer.from(JSON.stringify($payload));}",
	tree.statements.slice(8, 9),
)("payload");
ok(ts.isArrayLiteralExpression(payload));
const signed = payload.elements.slice(1).map((node) => {
	const term = node.getText();
	if (term === "parseMoveInt(expiresAtMs)") return "expiresAtMs";
	if (term === "parseMoveDigest(event.decisionDigest)") return "decisionDigest";
	ok(
		ts.isPropertyAccessExpression(node) &&
			node.expression.getText() === "event" &&
			!node.questionDotToken,
	);
	return node.name.text;
});
const required = ApprovedMoveSchema.fields
	.map((f) => f.localName)
	.filter((name) => !["signature", "changedAtMs", "undoAction"].includes(name));
deepStrictEqual([...signed].sort(), [...required].sort());
const agree = (field: string) => {
	const i = required.indexOf(field);
	ok(i >= 0);
	return `(= a${i} b${i})`;
};
const query = (omit: number) =>
	`(push)(assert (and ${signed
		.filter((_, i) => i !== omit)
		.map(agree)
		.join(
			" ",
		)}))(assert (not (and ${required.map(agree).join(" ")})))(check-sat)(pop)`;
solve(
	`(set-logic QF_LIA)
${required.map((_, i) => `(declare-const a${i} Int)(declare-const b${i} Int)`).join("\n")}
${query(-1)}
${signed.map((_, i) => query(i)).join("\n")}`,
	["unsat", ...signed.map(() => "sat")].join("\n"),
);
