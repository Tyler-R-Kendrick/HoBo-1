import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dispatchContext } from "../../../../../engine/model/mailbox.mts";
import { verifySimulation } from "../../../../economics/routing/model/check-simulation.mts";
import { matcher, parse, read, translator } from "./routing-syntax.mts";

const { match, capture } = matcher();
match(
	parse(`import * as Effect from "effect/Effect";
import { decodeEpochMs, NonEmptyReason, TrafficRouteId, } from "./ids.js";
import { StationRoutingApi } from "./model.js";
export const stationRoutingPort=Effect.gen(function*(){
const client=yield* StationRoutingApi.clientInProcess;
const run=Effect.runPromiseWith(yield* Effect.context());
return(routeId,bindings,now)=>{
const aggregateId=TrafficRouteId.make(routeId);
const targets=structuredClone(new Map(bindings));
return async(action)=>{
const {revision,evidence}=action;
const refused={revision,evidence,outcome:"refused"};
const demands=action.network.demands,d=demands[0];
const baseline=action.plan.scenarios[0];
const assignment=baseline?.routes[0];
if($invalid)return refused;
const endpoint=(id)=>d.paths.find((p)=>$hit)?.hops.at($offset);
const current=endpoint($old),next=endpoint($next);
const expectedIncumbent=current&&targets.get($currentKey);
const to=next&&targets.get($newKey);
const at=now();
if($unavailable)return refused;
const outcome=await run(client.ProposeBudgetMigration({
aggregateId,to,expectedIncumbent,preconditionsMet:true,
nowMs:decodeEpochMs($millis),
reason:NonEmptyReason.make(\`network revision \${revision}\`),
}).pipe(Effect.as("submitted"),Effect.catchTag([
"CutoverPreconditionRefused","CutoverCooldownActive","CutoverFlipLimitExceeded",
],()=>Effect.succeed("refused"))));
return {revision,evidence,outcome};
};
};
});`),
	parse(read("../dist/domain/stations/routing-action.js")),
);
const emit = translator(
	new Map(
		Object.entries({
			"action.fleetId": "fleet",
			routeId: "route",
			"demands.length": "count",
			"1": "1",
			d: "demand",
			"d.writer": "writer",
			"d.incumbent": "incumbent",
			"baseline?.served": "served",
			"baseline.routes.length": "routes",
			assignment: "assignment",
			"assignment.demand": "assigned",
			"d.id": "requested",
			expectedIncumbent: "current",
			to: "target",
			"Number.isSafeInteger(at)": "safe",
			at: "at",
			"action.network.now": "now",
			"action.expires": "expires",
			"1000": "1000",
		}),
	),
);
const endpointEmit = translator(
	new Map(
		Object.entries({
			"p.id": "pathId",
			id: "lookup",
			"-1": "(- 1)",
			"d.incumbent": "priorPath",
			"assignment.path": "plannedPath",
			current: "old",
			next: "next",
		}),
	),
);
const endpointTerms = read("StationEndpoints.smt2").replace(
	/@(\w+)/g,
	(_, id: string) => {
		const node = capture.get(`$${id}`);
		ok(node, id);
		capture.delete(`$${id}`);
		return endpointEmit(node);
	},
);
const definitions = [...capture]
	.map(
		([key, node]) =>
			`(define-fun ${key.slice(1)} () ${key === "$millis" ? "Int" : "Bool"} ${emit(node)})`,
	)
	.join("\n");
const script = read("StationPort.smt2").replace("; compiled", definitions);
const check = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:30"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(check(script), "sat\nunsat\nsat\nsat\nsat");
for (const term of [
	"(distinct fleet route)",
	"(distinct count 1)",
	"(distinct assigned requested)",
	"(not current)",
	"(not target)",
	"(not safe)",
	"(< at now)",
	"(>= at expires)",
	"(* at 1000)",
]) {
	ok(definitions.includes(term), term);
	strictEqual(
		check(script.replace(term, term.startsWith("(*") ? "at" : "false")).split(
			"\n",
		)[1],
		"sat",
		term,
	);
}
console.log(
	"Station proposal admission, receipt binding and exact epoch conversion checked",
);
const endpoints =
	script
		.slice(0, script.indexOf("(check-sat)"))
		.replace("QF_LIA", "QF_AUFLIA") + endpointTerms;
strictEqual(
	check(endpoints),
	"sat\nunsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat\nunsat\nunsat\nsat",
);
for (const [from, to, index] of [
	["(= pathId lookup)", "true", 1],
	[
		"(store previousRows pathId index)",
		"(store previousRows lookup index)",
		10,
	],
	["(>= (select previousRows pathId) 0)", "false", 10],
	["(store previousRows pathId index)", "previousRows", 10],
	["(ite found first index)", "index", 1],
	["(bound position)", "(bound index)", 1],
	["(or found hit)", "hit", 1],
	["(ite seen (bound position) 0)", "(bound position)", 1],
	["(lastHop (rowOf path))", "(lastHop path)", 3],
	["(>= (rowOf path) 0)", "(> (rowOf path) 0)", 3],
	["(> (select lengths row) 0)", "true", 3],
	["(ite (existsPath path)", "(ite true", 3],
	["(+ (select lengths row) (- 1))", "0", 3],
	["(endpoint priorPath)", "(endpoint plannedPath)", 3],
	["(endpoint plannedPath)", "(endpoint priorPath)", 3],
	["(select bindings old)", "(select bindings next)", 3],
	["(select bindings next)", "(select bindings old)", 3],
	["(= old 0)", "false", 3],
	["(= next 0)", "false", 3],
] as const)
	strictEqual(
		check(endpoints.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
export function verifySubmission(decisions: string, targets: string) {
	const endpoint = script
		.slice(script.indexOf("(declare-const"), script.indexOf("(check-sat)"))
		.replaceAll(/\bincumbent\b/g, "hasRoute");
	const journal = read("../../../../../engine/model/JournalPort.smt2")
		.replaceAll(/\bphase\b/g, "journalPhase")
		.replaceAll(/\bstamp\b/g, "journalStamp");
	const joined = [
		decisions,
		endpoint,
		journal,
		read("StationSubmission.smt2"),
	].join("\n");
	strictEqual(
		check(joined),
		"unsat\nsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat",
	);
	for (const [from, to] of [
		["(= r (rev s))", "true"],
		["(= e (token s))", "true"],
		["(= (journalPhase s) 2) (= r", "true (= r"],
		["(> r (rev s))", "(>= r (rev s))"],
		["(advance s false false revision now evidence false)", "s"],
		["(ite observe t (journalStamp s))", "t"],
	] as const)
		strictEqual(check(joined.replace(from, to)).split("\n")[6], "sat", from);
	for (const [from, to] of [
		["(and propose delivered)", "propose"],
		["(and ran acknowledged)", "ran"],
		["(and answered (not accepted))", "answered"],
		["(and refused settleDelivered)", "refused"],
		["revision now evidence false)", "revision now evidence true)"],
		["(and released settleAck)", "released"],
		["(= stamp millis)", "true"],
		["(= supplied true)", "true"],
		["(ite accepted (+ version 1) version)", "version"],
	] as const)
		strictEqual(check(joined.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"Compiled station admission, proposal decision and journal settlement agree across lost acknowledgements",
	);
	const prelude = joined.split("(push)")[0];
	ok(prelude);
	ok(prelude.includes("(define-fun afterJournal"));
	const journalDispatch = read(
		"../../../../../engine/model/JournalDispatch.smt2",
	).split("(check-sat)")[0];
	ok(journalDispatch);
	const actor =
		dispatchContext
			.replaceAll(/\bprior\b/g, "solverPrior")
			.replace("(set-logic ALL)", "") +
		"\n" +
		journalDispatch
			.replaceAll(/\bphase\b/g, "journalPhase")
			.replaceAll(/\bstamp\b/g, "journalStamp");
	const names = new Set(
		Array.from(
			actor.matchAll(/\((?:define-fun|declare-const) (\w+)\b/g),
			(m) => m[1],
		),
	);
	for (const id of ["point", "cash", "delay", "risk"]) names.add(id);
	const bridge = [
		prelude,
		actor.replace(/\b\w+\b/g, (x) => (names.has(x) ? `actor_${x}` : x)),
		read("ActorSubmission.smt2"),
	].join("\n");
	strictEqual(check(bridge), "unsat" + "\nsat".repeat(5));
	for (const [from, to] of [
		["(+ 1 (position actor_prior))", "(position actor_prior)"],
		["(= actor_revision revision)", "true"],
		["(= actor_evidence evidence)", "true"],
		["(= actor_writer writer)", "true"],
		["(= actor_until expires)", "true"],
		["(= actor_observed now)", "true"],
		["(= actor_returned answered)", "true"],
		[
			"actor_matchesRevision actor_matchesEvidence (= actor_result",
			"true actor_matchesEvidence (= actor_result",
		],
		["actor_matchesEvidence (= actor_result", "true (= actor_result"],
		["(ite submitted 3 2)", "(ite submitted 1 2)"],
		["(= actor_deliverLast settleDelivered)", "true"],
		["(= actor_acknowledgeLast settleAck)", "true"],
		[
			"(actor_le actor_f actor_rival) (<= (actor_value actor_chosen) (actor_value actor_f))",
			"true",
		],
	] as const)
		strictEqual(check(bridge.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"Optimal actor dispatch and compiled station replies agree on journal evidence, phase and settlement",
	);
	const paths =
		endpointTerms.slice(0, endpointTerms.indexOf("(declare-const pathId")) +
		endpointTerms
			.slice(
				endpointTerms.indexOf("(declare-const paths"),
				endpointTerms.indexOf(
					"(check-sat)",
					endpointTerms.indexOf("(declare-const paths"),
				),
			)
			.replaceAll(/\bcurrent\b/g, "hasExpected")
			.replaceAll(/\btarget\b/g, "hasDestination")
			.replaceAll(/\bexpected\b/g, "expectedKey")
			.replaceAll(/\bnext\b/g, "selectedHop");
	const command = targets.slice(
		targets.indexOf("(declare-datatype Target"),
		targets.indexOf("(define-fun bound "),
	);
	const identities = [
		bridge
			.slice(
				0,
				bridge.indexOf("(push)", bridge.indexOf("(assert actor_dispatch)")),
			)
			.replaceAll(/\bcurrent\b/g, "hasExpected")
			.replaceAll(/\btarget\b/g, "hasDestination"),
		paths,
		command,
		read("EndpointSubmission.smt2"),
	].join("\n");
	strictEqual(check(identities), "unsat" + "\nsat".repeat(5));
	for (const [from, to] of [
		["(= expected (select records expectedKey))", "true"],
		["(= destination (select records to))", "true"],
		["(= incumbent (identical current expected))", "true"],
		["(= same (identical current destination))", "true"],
		["(select bindings old)", "(select bindings selectedHop)"],
		["(select bindings selectedHop)", "(select bindings old)"],
		["(endpoint priorPath)", "(endpoint plannedPath)"],
		["(endpoint plannedPath)", "(endpoint priorPath)"],
		["(= hasExpected (distinct expectedKey 0))", "true"],
		["(= hasDestination (distinct to 0))", "true"],
		["(= (backend left) (backend right))", "true"],
		["(= (provider left) (provider right))", "true"],
	] as const)
		strictEqual(
			check(identities.replace(from, to)).split("\n")[0],
			"sat",
			from,
		);
	console.log(
		"Actor submission preserves the prior and selected endpoint identities through the station decision",
	);
	const { baselineProjection, baselineRank } = verifySimulation();
	const projection = baselineProjection
		.slice(0, baselineProjection.indexOf("(check-sat)"))
		.replace("(set-logic ALL)", "");
	const registers = new Set(
		Array.from(
			projection.matchAll(/\((?:define-fun|declare-const) (\w+)\b/g),
			(m) => m[1],
		),
	);
	const baseline = [
		"(set-logic ALL)",
		baselineRank,
		projection.replace(/\b\w+\b/g, (x) =>
			registers.has(x) ? `route_${x}` : x,
		),
		identities
			.slice(
				0,
				identities.indexOf(
					"(push)",
					identities.indexOf("(declare-const records"),
				),
			)
			.replace("(set-logic ALL)", "")
			.replace(
				"(declare-const paths (Array Int Bool))",
				`(declare-const otherPaths (Array Int Bool))
(define-fun paths () (Array Int Bool) (store otherPaths (select route_ids route_pick) true))`,
			),
		read("BaselineSubmission.smt2"),
	].join("\n");
	strictEqual(check(baseline), `unsat${"\nsat".repeat(6)}`);
	for (const [from, to] of [
		["(store otherPaths (select route_ids route_pick) true)", "otherPaths"],
		["(= actor_bestRank (encodeFirst route_pick stride rest))", "true"],
		["(= actor_exact (* route_width stride))", "true"],
		["(winningSlot actor_bestRank stride)", "0"],
		["(select route_ids winningIndex)", "(select route_ids 0)"],
		["(= served route_displayed)", "true"],
		["(= routes route_routeCount)", "true"],
		["(= requested route_demandKey)", "true"],
		["(= assigned route_assigned)", "true"],
		["(= plannedPath route_plannedPath)", "true"],
		["(and route_terminal (= count 1)", "(and true (= count 1)"],
		["(select route_ids route_position)", "(select route_ids 0)"],
		["(= destination (select records to))", "true"],
		["(= incumbent (identical current expected))", "true"],
		["(= same (identical current destination))", "true"],
	] as const)
		strictEqual(check(baseline.replace(from, to)).split("\n")[0], "sat", from);
	console.log(
		"A single demand reaches the station with its exact baseline assignment and endpoint",
	);
}
