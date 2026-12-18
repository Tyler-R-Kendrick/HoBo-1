import { ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { emptyLog, journalEntries, receipt } from "../dist/journal-log.js";
import { bind, parse } from "./bind.mts";

const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
const grammar = parse(`
export function emptyLog(){return {length:0n,blocks:[]};}
export function append(log,value){
 const blocks=log.blocks.slice();
 let width=1n;
 let tree={value};
 let previous=blocks.at(-1);
 while(previous&&previous.width===width){
 tree={left:previous.tree,right:tree};
 width*=$factor;
 blocks.pop();
 previous=blocks.at(-1);
 }
 blocks.push({width,tree});
 return {length:log.length+1n,blocks};
}
function* orderedTree(node,order){
 if("value" in node){yield node.value;return;}
 const left=orderedTree(node.left,order);
 const right=orderedTree(node.right,order);
 if(!order){yield* left;yield* right;return;}
 let a=left.next();
 let b=right.next();
 while(!a.done||!b.done){
 if(b.done||(!a.done&&order(a.value,b.value)<=0)){
 if(a.done)break;
 yield a.value;
 a=left.next();
 }else{
 yield b.value;
 b=right.next();
 }
 }
}
export function* records(log,order){
 let root;
 for(const block of log.blocks)
 root=root?{left:root,right:block.tree}:block.tree;
 if(root)yield* orderedTree(root,order);
}
export function receipt(log){
if(log.length<=$cap)return Array.from(records(log));
return {blocks:log.blocks.map((block)=>block.tree)};
}
export function* journalEntries(result){
if(Array.isArray(result)){yield* result;return;}
for(const tree of result.blocks)yield* orderedTree(tree,undefined);
}
`);
const code = read("../dist/journal-log.js");
const holes = new Map<string, import("typescript").Node>();
bind(grammar, parse(code), holes);
for (const [from, to] of [
	["log.blocks.slice()", "log.blocks"],
	["left: previous.tree, right: tree", "left: tree, right: previous.tree"],
	["blocks.pop()", "blocks.shift()"],
	["yield* left;", "yield* right;"],
	["<= 0", "< 0"],
	["left: root, right: block.tree", "left: block.tree, right: root"],
	["log.length + 1n", "log.length"],
] as const) {
	const changed = code.replace(from, to);
	ok(changed !== code);
	throws(() => bind(grammar, parse(changed), new Map()), {
		code: "ERR_ASSERTION",
	});
}
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
const factor = holes.get("$factor")?.getText();
ok(factor && /^[0-9]+n$/.test(factor));
const repeatBound = read(
	"../dist/_generated/cue/data_models/validate.js",
).match(/"repeat": \{ "allOf": \[\{ "maximum": (\d+) \}/g);
strictEqual(repeatBound?.length, 1);
const repeat = repeatBound[0]?.match(/\d+/)?.[0];
ok(repeat);
strictEqual(repeat, "10000");
let powers = String(1n << 143n);
for (let i = 142; i >= 0; i--)
	powers = `(ite (= height ${i}) ${1n << BigInt(i)} ${powers})`;
const blocks = read("JournalBlocks.smt2")
	.replaceAll("@repeat", repeat)
	.replace("@powers", powers)
	.replaceAll("@factor", factor.slice(0, -1))
	.replace("@carry", "(= last width)")
	.replace("@double", `(* width ${factor.slice(0, -1)})`)
	.replace("@shift", "(+ width i)");
strictEqual(
	check(blocks),
	"unsat\nsat\nsat\nunsat\nunsat\nsat\nsat\nunsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(= last width)", "(>= last width)"],
	["(* width 2)", "(* width 3)"],
	["(+ width i)", "i"],
	["(+ size 1) saved", "(+ size 1) size"],
] as const)
	strictEqual(
		check(blocks.slice(0, blocks.indexOf("(reset)")).replace(from, to)).split(
			"\n",
		)[0],
		"sat",
		from,
	);
for (const [from, to] of [
	["(ite empty 0 (+ h 1))", "(+ h 1)"],
	["(ite empty 1 (* (width h) 2))", "(ite empty 1 (width h))"],
	["(- (width h) 1)", "(width h)"],
	["(<= 0 resultHeight 141)", "(<= 0 resultHeight 140)"],
] as const)
	strictEqual(check(blocks.replace(from, to)).split("\n")[7], "sat", from);
const merge = read("MeterRuns.smt2").replace(
	"@pick",
	"(or (= right 0) (and (distinct left 0) (<= (- a b) 0)))",
);
strictEqual(check(merge), "unsat\nunsat\nsat\nsat\nsat");
strictEqual(
	check(merge.replace("(<= (- a b)", "(< (- a b)")).split("\n")[1],
	"sat",
);
console.log(
	"Journal blocks preserve append order, rollback snapshots and stable expiry traversal",
);

const cap = holes.get("$cap")?.getText();
ok(cap && /^[0-9]+n$/.test(cap));
const receiptProof = read("JournalReceipt.smt2").replace(
	"@flat",
	`(<= n ${cap.slice(0, -1)})`,
);
const empty = receipt(emptyLog());
ok(Array.isArray(empty));
strictEqual(empty.length, 0);
strictEqual(journalEntries(empty).next().done, true);
strictEqual(check(receiptProof), "unsat\nsat\nsat\nsat\nunsat\nsat\nsat");
for (const [from, to] of [
	["(<= n 4294967295)", "(and (> n 0) (<= n 4294967295))"],
	["(< slot n)", "(<= slot n)"],
	["(= n expected)", "(<= n expected)"],
	["(=> present recorded)", "true"],
] as const)
	strictEqual(
		check(receiptProof.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
for (const [from, to] of [
	["(<= n 4294967295)", "(< n 4294967295)"],
	["(+ offset local)", "local"],
	["(or prior match)", "match"],
	["(and hit (= pos slot))", "hit"],
	["(or (not present) next)", "next"],
] as const)
	strictEqual(
		check(receiptProof.replace(from, to)).split("\n")[4],
		"sat",
		from,
	);
