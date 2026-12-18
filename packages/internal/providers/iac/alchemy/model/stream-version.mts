import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { FleetAssignmentView } from "../dist/domain/backend-routing/model.js";
import { TrafficRoutingView } from "../dist/domain/stations/model.js";
import { contract, properties } from "./domain-schema.mts";
import { matcher, parse, read, translator } from "./routing-syntax.mts";
import { sequenceGuard, sourceUpdate } from "./view-gap.mts";

function one<T extends ts.Node>(
	root: ts.Node,
	guard: (n: ts.Node) => n is T,
	accept: (node: T) => boolean,
) {
	const matches: T[] = [];
	function visit(n: ts.Node) {
		if (guard(n) && accept(n)) matches.push(n);
		ts.forEachChild(n, visit);
	}
	visit(root);
	strictEqual(matches.length, 1);
	const match = matches[0];
	ok(match);
	return match;
}
function variable(root: ts.Node, key: string) {
	const value = one(
		root,
		ts.isVariableDeclaration,
		(n) => n.name.getText() === key,
	).initializer;
	ok(value);
	return value;
}
function field(root: ts.Node, key: string) {
	return one(root, ts.isPropertyAssignment, (n) => n.name.getText() === key)
		.initializer;
}
function invoke(root: ts.Node, fn: string) {
	return one(root, ts.isCallExpression, (n) => n.expression.getText() === fn);
}
const run = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:10"], {
		input,
		encoding: "utf8",
	}).trim();
for (const file of ["lib/Kernel.js", "src/Kernel.ts"]) {
	const kernel = ts.createSourceFile(
		file,
		read(`../node_modules/@alchemy.run/domain/${file}`),
		ts.ScriptTarget.ESNext,
		true,
	);
	const scope = variable(kernel, "aggregateKit");
	strictEqual(variable(scope, "commit").getText(), "commitOf(aggregate)");
	const decide = variable(scope, "decideAndCommit");
	const context = invoke(decide, "Aggregate.decisionOf");
	const append = invoke(decide, "commit");
	const eventBatch = append.arguments[3],
		base = append.arguments[2];
	ok(base && eventBatch);
	strictEqual(eventBatch.getText(), "judged.events");
	strictEqual(variable(decide, "decided").getText(), eventBatch.getText());
	const commit = variable(kernel, "commitOf");
	const runCommit = invoke(commit, "Effect.fnUntraced").arguments[0];
	ok(runCommit && ts.isFunctionExpression(runCommit));
	strictEqual(runCommit.parameters[2]?.name.getText(), "version");
	strictEqual(runCommit.parameters[3]?.name.getText(), "decided");
	const loop = one(
		commit,
		ts.isForOfStatement,
		(n) => n.expression.getText() === "decided.entries()",
	);
	strictEqual(loop.initializer.getText(), "const [index, event]");
	const insert = invoke(loop, "events.push");
	strictEqual(insert.arguments[0]?.getText(), "stored");
	const envelope = variable(loop, "envelope");
	const next = one(
		decide,
		ts.isObjectLiteralExpression,
		(s) =>
			ts.isReturnStatement(
				ts.isAsExpression(s.parent) ? s.parent.parent : s.parent,
			) &&
			s.properties.some(
				(p) =>
					ts.isPropertyAssignment(p) &&
					p.name.getText() === "_tag" &&
					p.initializer.getText() === '"Accepted"',
			),
	);
	const emit = translator(
		new Map([
			["version", "base"],
			["input.version", "prior"],
			["decided.length", "count"],
			["index", "i"],
			["1", "1"],
		]),
	);
	const script = read("StreamVersion.smt2")
		.replace("@base", emit(base))
		.replace("@context", emit(field(context, "version")))
		.replace("@seq", emit(field(envelope, "seq")))
		.replace("@next", emit(field(next, "version")));
	strictEqual(run(script), "sat\nunsat\nsat\nsat");
	for (const [from, to] of [
		["base () Int prior", "base () Int 0"],
		["context () Int prior", "context () Int 0"],
		["(+ base i)", "base"],
		["(+ prior count)", "(+ prior 1)"],
	] as const)
		strictEqual(run(script.replace(from, to)).split("\n")[1], "sat", from);
}
console.log(
	"Alchemy command context, event sequence and accepted stream version agree across both package entry points",
);
const compact = (n: ts.Node) =>
	n.getText().replaceAll(/\s/g, "").replaceAll(",)", ")");
const views = new Map<string, string>();
for (const [dir, extension] of [
	["lib", "js"],
	["src", "ts"],
] as const) {
	const load = (name: string) => {
		const path = `${dir}/${name}.${extension}`;
		return ts.createSourceFile(
			path,
			read("../node_modules/@alchemy.run/domain/" + path),
			ts.ScriptTarget.ESNext,
			true,
		);
	};
	const batch = variable(load("Kernel"), "applyBatch");
	strictEqual(
		compact(variable(batch, "current")),
		"codec&&snapshot.state!==null?codec.decode(snapshot.state):null",
	);
	strictEqual(
		compact(variable(batch, "checkpoints")),
		"{...snapshot.checkpoints}",
	);
	strictEqual(compact(variable(batch, "lastFact")), "snapshot.last");
	const loop = one(
		batch,
		ts.isForOfStatement,
		(n) => n.expression.getText() === "batch",
	);
	strictEqual(loop.initializer.getText(), "const delivery");
	ok(ts.isBlock(loop.statement));
	const [sent, old, future, duplicate] = loop.statement.statements;
	ok(
		sent &&
			old &&
			future &&
			duplicate &&
			ts.isIfStatement(old) &&
			ts.isIfStatement(future) &&
			ts.isIfStatement(duplicate),
	);
	strictEqual(compact(sent), "constsent=delivery.target.generation??0;");
	ok(
		ts.isContinueStatement(old.thenStatement) &&
			ts.isContinueStatement(duplicate.thenStatement),
	);
	ok(!old.elseStatement && !future.elseStatement && !duplicate.elseStatement);
	ok(compact(future.thenStatement).startsWith("{returnyield*Effect.die("));
	const assignment = (key: string) =>
		one(
			loop,
			ts.isBinaryExpression,
			(n) =>
				n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				compact(n.left) === key,
		);
	const save = assignment("checkpoints[delivery.source]");
	const last = assignment("lastFact");
	const update = assignment("current");
	strictEqual(save.parent.parent, loop.statement);
	strictEqual(last.parent.parent, loop.statement);
	ok(duplicate.end < save.pos && save.end < last.pos && last.end < update.pos);
	strictEqual(field(last.right, "stream").getText(), "delivery.source");
	strictEqual(
		compact(variable(loop, "before")),
		"stateful?(current??def.initial):null",
	);
	strictEqual(
		compact(variable(loop, "evolveFn")),
		"stateful?pick(evolve,delivery.tag,delivery.origin,route):undefined",
	);
	strictEqual(compact(update.right), "evolveFn(before,event,context)??null");
	const next = variable(batch, "next");
	strictEqual(compact(field(next, "state")), "encodeState(current)");
	ok(
		compact(next).includes(
			",checkpoints,seq,...(generation>0?{generation}:{}),...(lastFact===undefined?{}:{last:lastFact}),",
		),
	);
	const snapshot = one(load("Model"), ts.isObjectLiteralExpression, (n) =>
		n.properties.some(
			(p) =>
				ts.isPropertyAssignment(p) &&
				p.name.getText() === "position" &&
				p.initializer.getText().includes("snapshot."),
		),
	);
	strictEqual(
		compact(field(snapshot, "state")),
		"Option.getOrNull(decodeSnapshot(kernel,view,snapshot))",
	);
	strictEqual(compact(field(snapshot, "cursor")), "snapshot.seq");
	strictEqual(compact(field(snapshot, "position")), "snapshot.last??null");
	const translate = translator(
		new Map([
			["sent", "deliveryGen"],
			["generation", "consumerGen"],
			["checkpoints[delivery.source] ?? 0", "checkpoint"],
			["delivery.seq", "seq"],
		]),
	);
	const projection = read("ViewPosition.smt2")
		.replace("@old", translate(old.expression))
		.replace("@new", translate(future.expression))
		.replace("@skip", translate(duplicate.expression))
		.replace("@seq", translate(field(last.right, "seq")))
		.replace("@checkpoint", translate(save.right))
		.replace("@observed", "nextPosition");
	const fragment = projection.split("(push)")[0];
	ok(fragment);
	views.set(dir, fragment);
	strictEqual(run(projection), "unsat\nsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(>= checkpoint seq)", "(> checkpoint seq)"],
		["(< deliveryGen consumerGen)", "false"],
		["(> deliveryGen consumerGen)", "false"],
		["(ite applied seq position)", "position"],
		["(ite applied seq checkpoint)", "checkpoint"],
		["(evolve state seq)", "state"],
		["observed () Int nextPosition", "observed () Int nextCursor"],
	] as const)
		strictEqual(run(projection.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Single-source view snapshots preserve the last applied sequence across retries, stale generations and ordered updates",
);
const tasks = parse(`const deliverAll=Effect.suspend(function loop(){
const next=pending.shift();
if(!next){draining=false;return Effect.void;}
draining=true;
return next.run.pipe(Effect.flatMap(loop));
});
const startNext=Effect.suspend(()=>{
if(pending.length===0)return Effect.succeed(undefined);
const ready=[];
const seen=new Set();
for(const [i,work]of pending.entries()){
if($stop)break;
if(seen.has(work.lane))continue;
seen.add(work.lane);
ready.push($append);
}
const choice=ready.length>1&&options.choose?options.choose(ready.map((i)=>pending[i].label)):0;
const [work]=pending.splice(ready[choice]??$fallback,$width);
return work.run.pipe(Effect.as(work.label));
});
const enqueueWork=(work)=>Effect.suspend(()=>{
pending.push(...work);
if(options.manual||draining||pending.length===0)return Effect.void;
draining=true;
return Effect.forkDetach(drain).pipe(Effect.asVoid);
});`);
for (const file of ["lib/InMemory.js", "src/InMemory.ts"]) {
	const source = read("../node_modules/@alchemy.run/domain/" + file);
	const runtime = parse(
		ts.transpileModule(source, {
			compilerOptions: {
				target: ts.ScriptTarget.ESNext,
				module: ts.ModuleKind.ESNext,
			},
		}).outputText,
	);
	const { match, capture } = matcher();
	for (const id of ["deliverAll", "startNext", "enqueueWork"])
		match(variable(tasks, id), variable(runtime, id));
	const enqueue = variable(runtime, "enqueue");
	const calls = invoke(enqueue, "enqueueWork");
	strictEqual(calls.arguments.length, 1);
	strictEqual(
		calls.arguments[0]?.getText().replaceAll(/\s/g, "").replaceAll(",)", ")"),
		compact(invoke(enqueue, "deliveries.map")),
	);
	strictEqual(compact(field(enqueue, "run")), "deliver(delivery)");
	const lane = field(enqueue, "lane");
	ok(ts.isConditionalExpression(lane));
	strictEqual(compact(lane.whenFalse), "undefined");
	const gate = capture.get("$stop");
	ok(gate);
	const stop = translator(
		new Map([
			["work.lane", "hasLane"],
			["undefined", "false"],
		]),
	);
	const writer = translator(
		new Map([
			["delivery.target.kind", "0"],
			['"policy"', "1"],
		]),
	);
	const number = (key: string) => {
		const value = capture.get(key)?.getText();
		ok(value && /^\d+$/.test(value));
		return value;
	};
	const appended = capture.get("$append");
	ok(appended);
	const indexTerm = translator(new Map([["i", "scanned"]]));
	const script = read("ViewQueue.smt2")
		.replace("@append", indexTerm(appended))
		.replace("@lane", writer(lane.condition))
		.replace("@break", stop(gate))
		.replace("@width", number("$width"))
		.replace("@fallback", number("$fallback"));
	strictEqual(
		run(script),
		"unsat\nsat\nsat\nsat\nunsat\nsat\nsat\nunsat\nsat\nsat\nsat",
	);
	for (const [from, to, index] of [
		["(= 0 1)", "true", 0],
		["(= hasLane false)", "false", 0],
		["(ite available chosen 0)", "(ite available chosen later)", 0],
		["(- i 1)", "i", 0],
		["(- waiting 1)", "waiting", 4],
		["stored () Int scanned", "stored () Int (+ scanned 1)", 7],
		["stored () Int scanned", "stored () Int 0", 7],
		["(= slot count)", "(<= slot count)", 7],
		["(ite append (+ count 1) count)", "(+ count 1)", 7],
		["(+ position 1) position", "position position", 4],
	] as const)
		strictEqual(run(script.replace(from, to)).split("\n")[index], "sat", from);
}
console.log(
	"In-memory delivery queues preserve view order under manual and automatic scheduling",
);
for (const [folder, ext] of [
	["lib", "js"],
	["src", "ts"],
] as const) {
	const load = (id: string) =>
		ts.createSourceFile(
			"file." + ext,
			read(`../node_modules/@alchemy.run/domain/${folder}/${id}.${ext}`),
			ts.ScriptTarget.ESNext,
			true,
		);
	const backend = load("InMemory");
	const commit = one(
		backend,
		ts.isVariableDeclaration,
		(n) =>
			n.name.getText() === "commit" &&
			n.getText().includes("current.receipts.get(meta.commandId)"),
	);
	const send = one(
		backend,
		ts.isVariableDeclaration,
		(n) =>
			n.name.getText() === "send" &&
			compact(n).includes("commit(id,command,meta)"),
	);
	ok(compact(send).includes("lock.withPermits(1)(commit(id,command,meta))"));
	const route = invoke(commit, "Backfill.routeCommit");
	strictEqual(
		compact(route),
		"Backfill.routeCommit(sourceRole(id),kit.targets,current.routed,current.version,result.version,result.deliveries)",
	);
	const publish = invoke(commit, "enqueue");
	strictEqual(compact(publish), "enqueue(live.send,kit.deliver)");
	const save = one(
		commit,
		ts.isBinaryExpression,
		(n) => compact(n) === "current.version=result.version",
	);
	const block = save.parent.parent;
	ok(ts.isBlock(block));
	ok(ts.isExpressionStatement(save.parent));
	const at = block.statements.indexOf(save.parent);
	ok(at >= 3);
	strictEqual(
		block.statements
			.slice(at - 3, at + 1)
			.map(compact)
			.join(""),
		`constlive=yield*${compact(route)};current.routed=live.routed;current.state=result.state;current.version=result.version;`,
	);
	const committed = invoke(commit, "commits.push");
	const write = invoke(commit, "current.events.push");
	strictEqual(compact(write), "current.events.push(...result.events)");
	ok(
		route.end < save.pos &&
			save.end < committed.pos &&
			committed.end < write.pos &&
			write.end < publish.pos,
	);
	const backfill = variable(load("Backfill"), "routeCommit");
	strictEqual(
		compact(variable(backfill, "live")),
		"routeLive(targets,routed,before,after,deliveries)",
	);
	strictEqual(compact(field(backfill, "send")), "live.deliveries");
	strictEqual(compact(field(backfill, "routed")), "live.routed");
	const live = variable(load("CatchUp"), "routeLive");
	strictEqual(
		compact(variable(live, "base")),
		"routed??Object.fromEntries(targets.map((target)=>[target,before]))",
	);
	strictEqual(compact(variable(live, "next")), "{...base}");
	const predicate = variable(live, "live");
	ok(ts.isArrowFunction(predicate));
	const update = one(
		live,
		ts.isBinaryExpression,
		(n) => compact(n.left) === "next[target]",
	);
	ok(ts.isIfStatement(update.parent.parent));
	const loop = update.parent.parent.parent;
	ok(ts.isForOfStatement(loop) && !loop.awaitModifier);
	strictEqual(compact(loop.initializer), "consttarget");
	strictEqual(compact(loop.expression), "targets");
	strictEqual(
		compact(loop.statement),
		"if(live(target))" + compact(update) + ";",
	);
	strictEqual(update.operatorToken.kind, ts.SyntaxKind.EqualsToken);
	strictEqual(compact(update.parent.parent.expression), "live(target)");
	strictEqual(
		compact(field(live, "deliveries")),
		'deliveries.filter((delivery)=>delivery.target.kind==="policy"||live(targetId(delivery.target)))',
	);
	strictEqual(compact(field(live, "routed")), "next");
	const kernel = load("Kernel");
	const fan = invoke(variable(kernel, "commitOf"), "fanOut");
	const incoming = fan.arguments[1];
	ok(incoming);
	strictEqual(compact(field(incoming, "source")), "stream");
	strictEqual(compact(field(incoming, "seq")), "envelope.seq");
	strictEqual(compact(field(incoming, "event")), "stored.event");
	const appends = invoke(variable(kernel, "fanOut"), "out.push");
	strictEqual(
		compact(appends.arguments[0] ?? appends),
		"{...delivery,target,key,...(routes?{routes}:{}),}",
	);
	const term = translator(
		new Map([
			["base[target] ?? 0", "base"],
			["before", "head"],
			["after", "advance"],
			["version", "head"],
			["index", "0"],
			["1", "1"],
		]),
	);
	const script = read("ViewLive.smt2")
		.replace("@live", term(predicate.body))
		.replace("@update", term(update.right))
		.replace(
			"@sequence",
			term(field(variable(variable(kernel, "commitOf"), "envelope"), "seq")),
		);
	strictEqual(run(script), "unsat\nsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["live () Bool (= base head)", "live () Bool true"],
		["(+ (+ head 0) 1)", "head"],
		["(ite emitted advance base)", "base"],
		["(and accepted (not duplicate))", "accepted"],
		["(+ waiting (ite emitted 1 0))", "waiting"],
		["(< global limit)", "(<= global limit)"],
		["(<= (+ pending width) limit)", "true"],
	] as const)
		strictEqual(run(script.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Live Alchemy view enqueue preserves every contiguous source prefix and withholds lagging deliveries",
);
const moreByEntry = new Map<string, string>();
for (const [folder, ext] of [
	["lib", "js"],
	["src", "ts"],
] as const) {
	const source = (name: string) =>
		ts.createSourceFile(
			"file." + ext,
			read(`../node_modules/@alchemy.run/domain/${folder}/${name}.${ext}`),
			ts.ScriptTarget.ESNext,
			true,
		);
	const backfill = source("Backfill");
	const step = variable(backfill, "step");
	const host = one(
		backfill,
		ts.isVariableDeclaration,
		(n) =>
			n.name.getText() === "handoff" && n.getText().includes("host.markLive("),
	);
	const exclusive = invoke(host, "storage.exclusive");
	const guard = one(exclusive, ts.isIfStatement, (n) =>
		n.expression.getText().includes("host.version"),
	);
	strictEqual(
		compact(guard.thenStatement).replace("asconst;", ";"),
		'return"more";',
	);
	const mark = one(exclusive, ts.isIfStatement, (n) =>
		n.thenStatement.getText().includes("host.markLive("),
	);
	ok(guard.end < mark.pos);
	strictEqual(compact(mark.thenStatement), "yield*host.markLive(target);");
	const live = one(
		source("InMemory"),
		ts.isPropertyAssignment,
		(n) =>
			n.name.getText() === "markLive" && n.getText().includes("instance(id)"),
	);
	const set = one(
		live,
		ts.isPropertyAssignment,
		(n) => n.name.getText() === "[target]",
	);
	const index = variable(step, "through");
	ok(ts.isConditionalExpression(index));
	strictEqual(
		compact(index.whenTrue).replace("!.", "."),
		"routed[routed.length-1].seq",
	);
	const page = invoke(step, "net.source.log");
	strictEqual(
		compact(page),
		"net.source.log(state.ref,state.through,limits.page)",
	);
	const push = invoke(step, "net.consumer.push");
	strictEqual(compact(push), "net.consumer.push(target,key,deliveries)");
	const publish = one(step, ts.isIfStatement, (n) =>
		n.expression.getText().includes("latest.through"),
	);
	strictEqual(
		compact(publish.thenStatement),
		"yield*storage.put({[stateKey(target)]:{...latest,through}});",
	);
	const handoff = invoke(step, "net.source.handoff");
	strictEqual(
		compact(handoff),
		'net.source.handoff(after.ref,target,"",after.through)',
	);
	ok(
		page.end < index.pos &&
			index.end < push.pos &&
			push.end < publish.pos &&
			publish.end < handoff.pos,
	);
	strictEqual(
		compact(variable(step, "after")).replace(/!$/, ""),
		"(yield*getState(target))",
	);
	const term = translator(
		new Map([
			["(yield* host.version)", "current"],
			["yield* host.version", "current"],
			["through", "checkpoint"],
			["current.version", "current"],
			["latest !== undefined", "true"],
			["latest.through", "stored"],
			["state.through", "readFrom"],
			["routed.length", "rows"],
			["0", "0"],
			["routed !== undefined", "present"],
			["routed[target] ?? 0", "routed"],
		]),
	);
	moreByEntry.set(folder, term(guard.expression));
	const script = read("ViewHandoff.smt2")
		.replace(
			"@through",
			`(ite ${term(index.condition)} last ${term(index.whenFalse)})`,
		)
		.replace("@update", term(publish.expression))
		.replace("@more", term(guard.expression))
		.replace("@mark", term(mark.expression))
		.replace("@next", term(set.initializer));
	strictEqual(run(script), "unsat\nsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["last readFrom", "readFrom readFrom"],
		["(and done", "(and true"],
		["(= stored readFrom)", "true"],
		["(> current checkpoint)", "(>= current checkpoint)"],
		["(< routed checkpoint)", "false"],
		["(and live mark)", "mark"],
		["current routed", "routed routed"],
	] as const)
		strictEqual(run(script.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Catch-up pages publish only after delivery and hand off at the locked source version",
);
for (const [folder, ext] of [
	["src", "ts"],
	["lib", "js"],
] as const) {
	const source = (name: string) =>
		ts.createSourceFile(
			"file." + ext,
			read(`../node_modules/@alchemy.run/domain/${folder}/${name}.${ext}`),
			ts.ScriptTarget.ESNext,
			true,
		);
	const backend = source("InMemory"),
		kernel = source("Kernel"),
		backfill = source("Backfill");
	const log = field(
		one(
			backend,
			ts.isVariableDeclaration,
			(n) =>
				n.name.getText() === "sourceRole" &&
				compact(n).includes("instance(id).events.filter"),
		),
		"log",
	);
	const filter = one(
		log,
		ts.isCallExpression,
		(n) => compact(n.expression) === "instance(id).events.filter",
	);
	const predicate = filter.arguments[0];
	ok(predicate && ts.isArrowFunction(predicate));
	strictEqual(
		compact(log),
		"(after,limit)=>Effect.sync(()=>instance(id).events.filter((event)=>" +
			compact(predicate.body) +
			").slice(0,limit))",
	);
	const limit = field(variable(backfill, "defaultLimits"), "page");
	ok(ts.isNumericLiteral(limit));
	strictEqual(compact(variable(backend, "limits")), "Backfill.defaultLimits");
	const step = variable(backfill, "step");
	strictEqual(
		compact(variable(step, "routed")),
		"yield*host.route(target,state.ref,rows)",
	);
	const group = one(
		step,
		ts.isForOfStatement,
		(n) => n.expression.getText() === "routed",
	);
	strictEqual(
		compact(group),
		"for(constrowofrouted)for(constdeliveryofrow.deliveries){constlist=byKey.get(delivery.key)??[];list.push(delivery);byKey.set(delivery.key,list);}",
	);
	ok(group.end < invoke(step, "net.consumer.push").pos);
	const history = variable(kernel, "history");
	strictEqual(compact(variable(history, "seq")), "replayer.seqOf(row)");
	const loop = invoke(history, "Effect.forEach");
	strictEqual(loop.arguments[0]?.getText(), "rows");
	strictEqual(loop.arguments.length, 2);
	const cursor = one(loop, ts.isConditionalExpression, () => true);
	strictEqual(
		compact(loop),
		"Effect.forEach(rows,(row)=>{constseq=replayer.seqOf(row);returnEffect.map(replayer.replay({id,routed:Object.fromEntries(targets.map((t)=>[t," +
			compact(cursor) +
			"])),rows:[row],}),({deliveries})=>({seq,deliveries}));})",
	);
	const replay = variable(kernel, "replay");
	const lag = invoke(replay, "targets.filter").arguments[0];
	ok(lag && ts.isArrowFunction(lag));
	strictEqual(
		compact(variable(replay, "lagging")),
		"newSet(targets.filter((target)=>" + compact(lag.body) + "))",
	);
	strictEqual(
		compact(invoke(replay, "deliveries.push")),
		"deliveries.push(...(yield*route(row,lagging)))",
	);
	const aggregate = variable(kernel, "aggregateKit");
	const route = one(
		aggregate,
		ts.isCallExpression,
		(n) => n.expression.getText() === "replay",
	);
	strictEqual(
		compact(route).replace("(row:StoredEvent)", "(row)"),
		"replay(targetsOf(aggregate.aggregateName),input,(row)=>row.envelope.seq,routerOf(input.id))",
	);
	const select = variable(kernel, "replayerOf");
	const association = one(select, ts.isObjectLiteralExpression, (n) =>
		compact(n).includes("aggregateKit("),
	);
	strictEqual(
		compact(association).replace("(row:StoredEvent)", "(row)"),
		"{replay:aggregateKit(aggregate,()=>Effect.void).replay,seqOf:(row)=>row.envelope.seq,}",
	);
	const router = variable(aggregate, "routerOf");
	const fan = invoke(router, "fanOut");
	strictEqual(fan.arguments[2]?.getText(), "only");
	const output = fan.arguments[1];
	ok(output);
	strictEqual(
		compact(output).replace("(row.eventas{readonly_tag:string})", "row.event"),
		"{source:stream,seq:row.envelope.seq,origin:aggregate.aggregateName,tag:row.event._tag,event:row.event,envelope:row.envelope,history:true,}",
	);
	const replayLoop = one(
		replay,
		ts.isForOfStatement,
		(n) => n.expression.getText() === "input.rows",
	);
	strictEqual(
		compact(replayLoop),
		"for(constrowofinput.rows){constseq=seqOf(row);constlagging=" +
			compact(variable(replay, "lagging")) +
			";if(lagging.size===0)continue;deliveries.push(...(yield*route(row,lagging)));for(consttargetoflagging)routed[target]=seq;}",
	);
	const term = translator(
		new Map([
			["event.envelope.seq", "seq"],
			["after", "after"],
			["t === target", "requested"],
			["seq", "seq"],
			["1", "1"],
			["Number.MAX_SAFE_INTEGER", "cap"],
			["routed[target] ?? 0", "cursor"],
		]),
	);
	const more = moreByEntry.get(folder);
	ok(more);
	const proof = read("ViewPage.smt2")
		.replace("@more", more)
		.replace("@limit", limit.text)
		.replace("@cursor", term(cursor))
		.replace("@filter", term(predicate.body))
		.replace("@lag", term(lag.body));
	for (const [from, to] of [
		["(and retained match", "(and true match"],
		["(< size limit)", "(<= size limit)"],
		["(ite take seq last)", "seq"],
		["(or gap (and take", "(or false (and take"],
		["(> seq (+ last 1))", "(>= seq (+ last 1))"],
		["(> current checkpoint)", "(>= current checkpoint)"],
		["(or missed more)", "missed"],
	] as const)
		strictEqual(run(proof.replace(from, to)).split("\n")[5], "sat", from);
	strictEqual(
		run(proof),
		"unsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat",
	);
	for (const [from, to] of [
		["(> seq after)", "(>= seq after)"],
		["(- seq 1)", "seq"],
		["(< cursor seq)", "(<= cursor seq)"],
		["1) cap)", "1) 0)"],
		["(< (prefix index) limit)", "true"],
	] as const)
		strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"In-memory source pages and kernel history replay preserve contiguous rows and isolate the requested target",
);
for (const [folder, ext] of [
	["src", "ts"],
	["lib", "js"],
] as const) {
	const source = (name: string) =>
		ts.createSourceFile(
			"file." + ext,
			read(`../node_modules/@alchemy.run/domain/${folder}/${name}.${ext}`),
			ts.ScriptTarget.ESNext,
			true,
		);
	const module = source("Backfill");
	const order = variable(module, "orderKey"),
		pad = variable(module, "pad"),
		starves = variable(module, "starves");
	ok(
		ts.isArrowFunction(order) &&
			ts.isArrowFunction(pad) &&
			ts.isArrowFunction(starves),
	);
	strictEqual(
		compact(pad.body),
		'String(Math.max(0,Math.floor(n))).padStart(width,"0")',
	);
	const key = compact(order.body).match(
		/^`bf:b:\$\{enc\(target\)\}:\$\{pad\(delivery\.envelope\.at,(\d+)\)\}:\$\{enc\(delivery\.source\)\}:\$\{pad\(delivery\.seq,(\d+)\)\}`$/,
	);
	ok(key?.[1] && key[2]);
	const list = field(variable(source("InMemory"), "memoryStorage"), "list");
	const sorted = one(list, ts.isForOfStatement, () => true);
	strictEqual(compact(sorted.expression), "[...data.keys()].sort()");
	strictEqual(
		compact(invoke(sorted, "out.push")).replace("asA]", "]"),
		"out.push([key,data.get(key)])",
	);
	const merge = variable(module, "applyBuffered");
	const applied = one(
		merge,
		ts.isForOfStatement,
		(n) => n.expression.getText() === "page",
	);
	strictEqual(compact(invoke(applied, "host.apply")), "host.apply([delivery])");
	const buffer = variable(module, "buffer");
	const typed = ext === "ts";
	const consumption = ts.createSourceFile(
		"consume.ts",
		`function* consume(){
const feeds=new Map${typed ? "<string, Feed>" : ""}();
const applied${typed ? ": Array<Delivery>" : ""}=[];
let starved=false;
for(const [,delivery] of page){
const feed=feeds.get(delivery.source)??(yield* storage.get${typed ? "<Feed>" : ""}(feedKey(target,delivery.source)))${typed ? "!" : ""};
const row=orderKey(target,delivery);
const held=(yield* storage.get(heldKey(row)))!==undefined;
if(held) yield* storage.delete([heldKey(row)]);
const next=held?feed:{...feed,buffered:feed.buffered-1};
feeds.set(delivery.source,next);
yield* host.apply([delivery]);
applied.push(delivery);
if(starves(next)){starved=true;break;}
}
if(applied.length>0){
yield* storage.delete(page.slice(0,applied.length).map(([row])=>row));
for(const [stream,feed] of feeds) yield* putFeed(target,stream,feed);
}
}`,
		ts.ScriptTarget.ESNext,
		true,
	).statements[0];
	ok(consumption && ts.isFunctionDeclaration(consumption) && consumption.body);
	const block = applied.parent;
	ok(ts.isBlock(block));
	const start = block.statements.indexOf(applied) - 3;
	ok(start >= 0);
	for (const [index, expected] of consumption.body.statements.entries()) {
		const statement = block.statements[start + index];
		ok(statement);
		matcher().match(expected, statement);
	}

	const pattern = ts.createSourceFile(
		"check.ts",
		`function* test(){
const feeds=new Map${typed ? "<string, Feed>" : ""}();
for(const delivery of deliveries){
const key=orderKey(target,delivery);
const feed=feeds.get(delivery.source)??(yield* storage.get${typed ? "<Feed>" : ""}(feedKey(target,delivery.source)))??{ref:null,cursor:0,live,buffered:0,};
if((yield* storage.get(key))!==undefined){
if($release){
yield* storage.delete([heldKey(key)]);
feeds.set(delivery.source,{...feed,buffered:feed.buffered+1});
}
continue;
}
yield* storage.put({[key]:delivery});
if($defer){
yield* storage.put({[heldKey(key)]:true});
feeds.set(delivery.source,feed);
continue;
}
feeds.set(delivery.source,{...feed,buffered:feed.buffered+1});
}
for(const [stream,feed] of feeds) yield* putFeed(target,stream,feed);
}`,
		ts.ScriptTarget.ESNext,
		true,
	).statements[0];
	ok(pattern && ts.isFunctionDeclaration(pattern) && pattern.body);
	ok(ts.isArrowFunction(buffer) && ts.isCallExpression(buffer.body));
	strictEqual(buffer.body.expression.getText(), "Effect.gen");
	strictEqual(buffer.body.arguments.length, 1);
	const action = buffer.body.arguments[0];
	ok(action && ts.isFunctionExpression(action) && action.asteriskToken);
	const { match, capture } = matcher();
	strictEqual(
		buffer.parameters.map((param) => param.name.getText()).join(","),
		"target,deliveries,live",
	);
	strictEqual(action.parameters.length, 0);
	const expected = pattern.body;
	match(expected, action.body);
	const actual = action.body.getText();
	for (const [from, to] of [
		["buffered: 0", "buffered: 9"],
		["feeds.get", "feeds.delete"],
		["putFeed(target, stream, feed)", "putFeed(target, stream, null)"],
	] as const) {
		const changed = actual.replace(from, to);
		ok(changed !== actual);
		const mutant = ts.createSourceFile(
			"mutant.ts",
			"function* test()" + changed,
			ts.ScriptTarget.ESNext,
			true,
		).statements[0];
		ok(mutant && ts.isFunctionDeclaration(mutant) && mutant.body);
		const body = mutant.body;
		throws(() => matcher().match(expected, body), { code: "ERR_ASSERTION" });
	}
	const release = capture.get("$release"),
		defer = capture.get("$defer");
	ok(release && defer);
	const emit = translator(
		new Map([
			["feed !== undefined", "true"],
			["feed.live", "live"],
			["feed.buffered", "n"],
			["0", "0"],
			["live", "arrivingLive"],
			["feed.ref !== null", "known"],
			["(yield* storage.get(heldKey(key))) !== undefined", "held"],
		]),
	);
	const proof = read("ViewBuffer.smt2")
		.replace("@clock", String(10n ** BigInt(key[1])))
		.replace("@seq", String(10n ** BigInt(key[2])))
		.replace("@release", emit(release))
		.replace("@defer", emit(defer))
		.replace("@starve", emit(starves.body));
	strictEqual(run(proof), "unsat\nsat\nsat\nsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(ite held 0 1)", "1"],
		["(ite held 0 1)", "0"],
		["(+ removed otherHeld)", "removed"],
		["(and arrivingLive known)", "arrivingLive"],
		["(and arrivingLive known)", "false"],
		["(ite defer buffered", "(ite defer 0"],
		["(and held (not release))", "false"],
		["(not arrivingLive) held", "true held"],
		["(not live))", "true)"],
		["(= n 0)", "false"],
		["1000000000000)", "1000000000)"],
		["1000000000000000)", "100000000000000)"],
	] as const)
		strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Single-source history accounts for held live rows and orders buffered rows under a monotone host clock",
);
for (const [folder, ext] of [
	["src", "ts"],
	["lib", "js"],
] as const) {
	const source = (name: string) =>
		ts.createSourceFile(
			"file." + ext,
			read(`../node_modules/@alchemy.run/domain/${folder}/${name}.${ext}`),
			ts.ScriptTarget.ESNext,
			true,
		);
	const memory = source("InMemory");
	const write = one(
		memory,
		ts.isVariableDeclaration,
		(n) =>
			n.name.getText() === "apply" &&
			compact(n).includes("kit.apply(key,before,deliveries)"),
	);
	const load = variable(write, "before"),
		result = variable(write, "result");
	strictEqual(compact(load), "yield*SubscriptionRef.get(current.snapshot)");
	strictEqual(compact(result), "yield*kit.apply(key,before,deliveries)");
	const save = one(write, ts.isCallExpression, (n) =>
		compact(n).startsWith("SubscriptionRef.set(current.snapshot,"),
	);
	strictEqual(
		compact(save),
		"SubscriptionRef.set(current.snapshot,result.snapshot)",
	);
	ok(load.end < result.pos && result.end < save.pos);
	const body = load.parent.parent.parent.parent;
	ok(ts.isBlock(body));
	strictEqual(result.parent.parent.parent.parent, body);
	ok(
		ts.isYieldExpression(save.parent) &&
			save.parent.asteriskToken &&
			ts.isExpressionStatement(save.parent.parent),
	);
	strictEqual(save.parent.parent.parent, body);
	const references = (root: ts.Node) => {
		const uses: string[] = [];
		function visit(n: ts.Node) {
			if (ts.isIdentifier(n) && n.text === "current") {
				const parent = n.parent;
				ok(
					ts.isPropertyAccessExpression(parent) ||
						ts.isVariableDeclaration(parent),
				);
				if (compact(parent) === "current.snapshot")
					uses.push(compact(parent.parent));
			}
			if (ts.isIdentifier(n) && n.text === "before")
				uses.push(compact(n.parent));
			ts.forEachChild(n, visit);
		}
		visit(root);
		return uses.join("|");
	};
	const access = references(write);
	strictEqual(
		access,
		[
			"before=yield*SubscriptionRef.get(current.snapshot)",
			"SubscriptionRef.get(current.snapshot)",
			"kit.apply(key,before,deliveries)",
			"before.seq",
			"SubscriptionRef.set(current.snapshot,result.snapshot)",
		].join("|"),
	);
	const changed = write
		.getText()
		.replace(
			"const result =",
			"yield* SubscriptionRef.update(current.snapshot, () => null); const result =",
		);
	ok(changed !== write.getText());
	const mutation = ts.createSourceFile(
		"mutant." + ext,
		"const " + changed + ";",
		ts.ScriptTarget.ESNext,
		true,
	);
	ok(references(mutation) !== access);
	const kernel = source("Kernel");
	const decoder = variable(kernel, "decodeEnvelope");
	strictEqual(compact(field(decoder, "seq")), "json.seq");
	const batch = variable(kernel, "applyBatch");
	strictEqual(
		compact(variable(batch, "envelope")),
		"decodeEnvelope(delivery.envelope)",
	);
	const context = variable(batch, "context");
	ok(compact(context).includes(",envelope,at:envelope.at,"));
	ok(!compact(batch).includes("catch("));
	const kit = variable(kernel, "viewKit");
	const apply = one(
		kit,
		ts.isPropertyAssignment,
		(n) =>
			n.name.getText() === "apply" &&
			compact(n).includes("applyBatch(key,snapshot,batch,false)"),
	);
	strictEqual(
		compact(apply.initializer),
		"(key,snapshot,batch)=>applyBatch(key,snapshot,batch,false)",
	);
}
console.log(
	"View evolution receives the stored source sequence before any snapshot publication",
);
for (const [folder, ext] of [
	["src", "ts"],
	["lib", "js"],
] as const) {
	const source = (name: string) =>
		ts.createSourceFile(
			"file." + ext,
			read(`../node_modules/@alchemy.run/domain/${folder}/${name}.${ext}`),
			ts.ScriptTarget.ESNext,
			true,
		);
	const store = one(
		source("InMemory"),
		ts.isPropertyAssignment,
		(n) => n.name.getText() === "view" && n.getText().includes("keys.clear()"),
	);
	const reset = one(store, ts.isIfStatement, (n) =>
		n.thenStatement.getText().includes("keys.clear()"),
	);
	strictEqual(
		compact(reset.thenStatement),
		"{keys.clear();stash.generation=kit.generation;}",
	);
	const get = variable(store, "get");
	ok(reset.end < get.pos);
	strictEqual(compact(variable(get, "found")), "keys.get(key)");
	strictEqual(
		compact(
			one(
				get,
				ts.isCallExpression,
				(n) =>
					n.expression.getText() === "SubscriptionRef.make" &&
					n.arguments[0]?.getText() === "emptySnapshot",
			),
		),
		"SubscriptionRef.make(emptySnapshot)",
	);
	strictEqual(
		compact(variable(source("Platform"), "emptySnapshot")),
		"{state:null,version:0,checkpoints:{},seq:0,}",
	);
	const readGate = variable(source("Model"), "readAtLeast");
	strictEqual(compact(variable(readGate, "read")), "store.read(id)");
	strictEqual(compact(variable(readGate, "atLeast")), "options?.atLeast");
	const bypass = one(readGate, ts.isIfStatement, () => true);
	strictEqual(compact(bypass), "if(!atLeast)returnread;");
	const poll = variable(readGate, "poll");
	ok(ts.isArrowFunction(readGate) && ts.isBlock(readGate.body));
	const comma = ext === "ts" ? "," : "";
	const expected = ts.createSourceFile(
		"reader.ts",
		`function readAtLeast(){
	const read=store.read(id);
	const atLeast=options?.atLeast;
	if(!atLeast)return read;
	const poll=read.pipe(Effect.flatMap((snapshot)=>$check?Effect.succeed(snapshot):Effect.fail("stale"${ext === "ts" ? " as const" : ""})${comma}),Effect.retry({schedule:Schedule.spaced("25 millis"),times:Math.ceil(Duration.toMillis(Duration.fromInputUnsafe(options?.timeout??"10 seconds"))/25${comma}),})${comma});
	return Effect.gen(function*(){const wait=yield* RunWait;return yield* wait(poll);}).pipe(Effect.mapError(()=>View.ConsistencyTimeout.make({view:view.viewName,key:id,stream:atLeast.stream,version:atLeast.version,})${comma})${comma});
	}`,
		ts.ScriptTarget.ESNext,
		true,
	).statements[0];
	ok(expected && ts.isFunctionDeclaration(expected) && expected.body);
	const template = expected.body;
	matcher().match(template, readGate.body);
	for (const [from, to] of [
		["read.pipe(", "store.read(other).pipe("],
		["wait(poll)", "wait(read)"],
		["Effect.fail(", "Effect.succeed("],
	] as const) {
		const text = readGate.body.getText().replace(from, to);
		ok(text !== readGate.body.getText());
		const changed = ts.createSourceFile(
			"mutant." + ext,
			"function changed()" + text,
			ts.ScriptTarget.ESNext,
			true,
		).statements[0];
		ok(changed && ts.isFunctionDeclaration(changed) && changed.body);
		const body = changed.body;
		throws(() => matcher().match(template, body), { code: "ERR_ASSERTION" });
	}
	const result = one(poll, ts.isConditionalExpression, () => true);
	strictEqual(compact(result.whenTrue), "Effect.succeed(snapshot)");
	strictEqual(
		compact(result.whenFalse).replace("asconst", ""),
		'Effect.fail("stale")',
	);
	strictEqual(compact(invoke(readGate, "wait")), "wait(poll)");
	const emit = translator(
		new Map([
			["stash.generation", "stored"],
			["kit.generation", "deployed"],
			["snapshot.checkpoints[atLeast.stream] ?? 0", "position"],
			["atLeast.version", "version"],
		]),
	);
	const proof = read("ViewRead.smt2")
		.replace("@reset", emit(reset.expression))
		.replace("@satisfied", emit(result.condition));
	strictEqual(run(proof), "unsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat");
	for (const [from, to] of [
		["(> remaining 0)", "(>= remaining 0)"],
		["(= remaining 0)", "true"],
		["success () Bool satisfied", "success () Bool true"],
		["(< previous version) (=>", "true (=>"],
		["(- budget tried)", "budget"],
	] as const)
		strictEqual(run(proof.replace(from, to)).split("\n")[5], "sat", from);
	const fragment = views.get(folder);
	ok(fragment);
	const guarded = fragment.replace(
		"(define-fun applied () Bool (not (or obsolete fails duplicate)))",
		"(define-fun applied () Bool (and (not (or obsolete fails duplicate)) (not " +
			sequenceGuard +
			")))",
	);
	const connected =
		guarded +
		read("ViewDelivery.smt2")
			.replace("@version", sourceUpdate)
			.replace(
				"@reset",
				emit(reset.expression).replace(/\bdeployed\b/g, "consumerGen"),
			)
			.replace(
				"@satisfied",
				emit(result.condition)
					.replace(/\bposition\b/g, "visible")
					.replace(/\bversion\b/g, "minimum"),
			);
	strictEqual(run(connected), "unsat\nsat\nsat\nsat\nsat");
	for (const [from, to] of [
		[sequenceGuard, "false"],
		["(ite applied seq checkpoint)", "checkpoint"],
		[
			"sourceVersion () Int (ite applied seq checkpoint)",
			"sourceVersion () Int checkpoint",
		],
		["(ite applied seq position)", "position"],
		["(evolve state seq)", "state"],
		["(>= visible minimum)", "true"],
		["(= source requested)", "true"],
		["(< stored consumerGen)", "false"],
		["(< deliveryGen consumerGen)", "false"],
	] as const)
		strictEqual(run(connected.replace(from, to)).split("\n")[0], "sat", from);
	for (const [from, to] of [
		["(< stored deployed)", "false"],
		["(>= position version)", "(> position version)"],
		["(>= position version)", "true"],
		["(= stream requested) checkpoint", "true checkpoint"],
		["(not pinned) satisfied", "true satisfied"],
	] as const)
		strictEqual(run(proof.replace(from, to)).split("\n")[0], "sat", from);
}
console.log(
	"Generation reset and atLeast polling bind successful reads to the requested stream prefix",
);
function reducerCoverage(tags: string[], handlers: Map<string, ts.Expression>) {
	strictEqual(new Set(tags).size, tags.length);
	deepStrictEqual(new Set(handlers.keys()), new Set(tags));
	for (const handler of handlers.values()) ok(ts.isArrowFunction(handler));
}
for (const [view, folder] of [
	[FleetAssignmentView, "backend-routing"],
	[TrafficRoutingView, "stations"],
] as const) {
	const def = view.definition;
	strictEqual(def.from.length, 1);
	strictEqual(def.from[0], def.key);
	ok(def.state && def.evolve);
	strictEqual(def.keyOf, undefined);
	const tags = def.key.definition.events.map((e) => e.tag);
	const produced = def.key.definition.commands.flatMap((c) =>
		c.events.map((e) => e.tag),
	);
	deepStrictEqual(new Set(tags), new Set(produced));
	deepStrictEqual(new Set(tags), new Set(Object.keys(def.evolve)));
	const model = parse(read(`../dist/domain/${folder}/model.js`));
	const handlers = properties(
		contract(model, view.viewName, "Domain.View").get("evolve"),
	);
	reducerCoverage(tags, handlers);
	for (const key of tags) {
		const changed = new Map(handlers);
		changed.delete(key);
		throws(() => reducerCoverage(tags, changed));
		changed.set(key, ts.factory.createObjectLiteralExpression());
		throws(() => reducerCoverage(tags, changed));
	}
}
for (const path of ["src/Kernel.ts", "lib/Kernel.js"]) {
	const code = ts.transpileModule(
		read("../node_modules/@alchemy.run/domain/" + path),
		{
			compilerOptions: {
				target: ts.ScriptTarget.ESNext,
				module: ts.ModuleKind.ESNext,
				removeComments: true,
			},
		},
	).outputText;
	const kernel = parse(code);
	const body = (key: string) => {
		const node = variable(kernel, key);
		ok(ts.isArrowFunction(node), key);
		return compact(node.body);
	};
	strictEqual(body("handlers"), "value");
	strictEqual(
		body("keyOfSource"),
		'entry.kind==="aggregate"?entry.aggregate:entry.view.definition.key',
	);
	strictEqual(
		body("consumes"),
		"{constdef=view.definition;returnBoolean(def.evolve?.[tag]||def.evolve?.[source]||def.emit?.[tag]||def.emit?.[source]||def.events?.some((event)=>event.tag===tag));}",
	);
	ok(
		body("outputTags").startsWith(
			'{if(entry.kind==="aggregate")returncodecsOf(entry.aggregate).events;',
		),
	);
	strictEqual(
		body("subscribe"),
		"{constbyTag=subscribers.get(source)??newMap();subscribers.set(source,byTag);constlist=byTag.get(tag)??[];byTag.set(tag,list);list.push(subscriber);}",
	);
	strictEqual(
		body("pick"),
		'{consthandler=map?.[tag]??map?.[source];if(typeofhandler==="function")returnhandler;returnhandler&&route!==undefined?handler[route]:undefined;}',
	);
	strictEqual(
		body("fanOut"),
		"{constout=[];for(constsubscriberofsubscribers.get(delivery.origin)?.get(delivery.tag)??[]){consttarget=targetOf(subscriber);if(only&&!only.has(CatchUp.targetId(target)))continue;for(const{key,routes}ofsubscriber.route(input)){out.push({...delivery,target,key,...(routes?{routes}:{}),});}}returnout;}",
	);
	const codec = one(
		kernel,
		ts.isPropertyAssignment,
		(n) =>
			n.name.getText() === "events" &&
			compact(n.initializer).startsWith("newSet(def.events.map("),
	);
	strictEqual(compact(codec.initializer), "newSet(def.events.map((e)=>e.tag))");
	const router = variable(kernel, "routerOf");
	const delivered = invoke(router, "fanOut").arguments[1];
	ok(delivered);
	strictEqual(compact(field(delivered, "tag")), "row.event._tag");
	strictEqual(compact(field(delivered, "origin")), "aggregate.aggregateName");
	strictEqual(compact(field(delivered, "seq")), "row.envelope.seq");
	const route = variable(kernel, "keyRoute");
	strictEqual(
		compact(variable(route, "custom")),
		"handlers(def.keyOf)?.[tag]??handlers(def.keyOf)?.[source]",
	);
	const identity = one(
		route,
		ts.isIfStatement,
		(n) => compact(n.expression) === "keyOfSource(upstream)===def.key",
	);
	strictEqual(
		compact(identity.thenStatement),
		"{constroute=(input)=>[{key:Aggregate.targetId(input.source)}];identityRoutes.add(route);returnroute;}",
	);
	const viewKit = variable(kernel, "viewKit");
	strictEqual(compact(variable(viewKit, "evolve")), "handlers(def.evolve)");
	strictEqual(compact(variable(viewKit, "stateful")), "def.state!==undefined");
	const delivery = variable(viewKit, "applyBatch");
	const routes = one(
		delivery,
		ts.isForOfStatement,
		(n) => n.initializer.getText() === "const route",
	);
	strictEqual(
		compact(routes.expression),
		"covered?[]:(delivery.routes??[undefined])",
	);
	const sourceLoop = one(
		kernel,
		ts.isForOfStatement,
		(n) =>
			n.expression.getText() === "def.from" &&
			n.getText().includes("subscribe("),
	);
	strictEqual(
		compact(sourceLoop.statement),
		'{constupstream=sourceEntry(view.viewName,source);if(!upstream)continue;constname=nameOf(source);for(consttagofoutputTags(upstream)){if(!consumes(view,tag,name))continue;subscribe(name,tag,{kind:"view",name:view.viewName,route:keyRoute(view.viewName,def,upstream,name,tag),});}}',
	);
}
console.log(
	"All command event tags select one direct reducer on their own aggregate key in both installed kernels",
);
