import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { matcher, parse, read, translator } from "./routing-syntax.mts";
import { verifyTtlHistory } from "./station-view.mts";

const { match, capture } = matcher();
const source = parse(read("../dist/domain/stations/TrafficRoute.aggregate.js"));
const expected = parse(`function decayFlipWindow(state, nowMs) {
if(state.flipWindowStartMs !== null && $decay) {
return {...state, swapsInWindow:ZERO_COUNT, flipWindowStartMs:null,};
}
return state;
}
function swapsAfterCompletion(state,completedAtMs) {
 const decayed=decayFlipWindow(state,completedAtMs);
 if(decayed.flipWindowStartMs===null || completedAtMs-decayed.flipWindowStartMs > decayed.policy.flipWindowMs) {
 return {swapsInWindow:decodeNonNegativeCount(1),flipWindowStartMs:completedAtMs,};
 }
 return {swapsInWindow:decodeNonNegativeCount($increment),flipWindowStartMs:decayed.flipWindowStartMs,};
}
export function staleResolution(state,resolvedAtMs) {
 return $stale;
}
const handlers={
ResolveTrafficCutoverReconciliation: (state, cmd, ctx) => {
 if(ctx.version!==cmd.expectedVersion || ctx.version >= 9007199254740991 - 1) {
 return new CutoverPreconditionRefused({reason:"preconditions-failed",});
 }
 if(state._tag!=="ReconciliationRequired"){
 return new CutoverPreconditionRefused({reason:"not-awaiting-reconciliation",});
 }
 if(staleResolution(state,cmd.resolvedAtMs)){
						return new CutoverPreconditionRefused({ reason: "preconditions-failed", });
					}
					return [new CutoverReconciliationResolved({
 incumbent:state.incumbent,
 ttlSeconds:state.ttlSeconds,
 policy:state.policy,
 resolvedAtMs:cmd.resolvedAtMs,
 }),];
},
CutoverReconciliationRequired: (state,event)=>{
 if(state._tag==="Unregistered") {return state;}
 return {
 _tag:"ReconciliationRequired",
 incumbent:state.incumbent,
 policy:state.policy,
 ttlSeconds:state.ttlSeconds,
 swapsInWindow:state.swapsInWindow,
 lastCompletedAtMs:state.lastCompletedAtMs,
 lastRollbackAtMs:state._tag==="Ramping" || state._tag==="TtlLowering" ? null : state.lastRollbackAtMs,
 proposedAtMs:state._tag==="Steady" || state._tag==="RolledBack" ? null : state.proposedAtMs,
 flipWindowStartMs:state.flipWindowStartMs,
 reason:event.reason,
 };
},
CutoverReconciliationResolved: (state,event)=>{
 if(state._tag!=="ReconciliationRequired" || staleResolution(state,event.resolvedAtMs)) {return state;}
 return {
 _tag:"Steady",
 incumbent:state.incumbent,
 policy:state.policy,
 ttlSeconds:state.ttlSeconds,
 swapsInWindow:state.swapsInWindow,
 flipWindowStartMs:state.flipWindowStartMs,
 lastCompletedAtMs:event.resolvedAtMs,
 lastRollbackAtMs:$retained,
 };
},

ProposeBudgetMigration: (state, cmd, ctx) => {
 if(ctx.version > 9007199254740991 - 104) {
 return new CutoverPreconditionRefused({
 reason:"preconditions-failed",
 });
 }

			switch (state._tag) {
				case "Unregistered":
					return new CutoverPreconditionRefused({
						reason: "incumbent-not-registered",
					});
				case "ReconciliationRequired":
					return new CutoverPreconditionRefused({
						reason: "reconciliation-pending",
					});
				case "TtlLowering":
				case "Ramping":
					return new CutoverPreconditionRefused({
						reason: "cutover-already-in-progress",
					});
				case "Steady":
				case "RolledBack": {
					const windowed = decayFlipWindow(
						{
							swapsInWindow: state.swapsInWindow,
							flipWindowStartMs: state.flipWindowStartMs,
							policy: state.policy,
						},
						cmd.nowMs);
					if (sameTarget(state.incumbent, cmd.to)) {
						return new CutoverPreconditionRefused({
							reason: "target-matches-incumbent",
						});
					}
					if (
						!cmd.preconditionsMet ||
						(cmd.expectedIncumbent &&
							!sameTarget(state.incumbent, cmd.expectedIncumbent))
					) {
						return new CutoverPreconditionRefused({
							reason: "preconditions-failed",
						});
					}
					if (
						state.lastCompletedAtMs !== null &&
						$overflowCompleted
					) {
						return new CutoverPreconditionRefused({
							reason: "preconditions-failed",
						});
					}
					if (
						state.lastCompletedAtMs !== null &&
						$coolingCompleted
					) {
						return new CutoverCooldownActive({
							nextAllowedAtMs: decodeEpochMs(
								$deadlineCompleted),
							nowMs: cmd.nowMs,
						});
					}
					if (
						state.lastRollbackAtMs !== null &&
						$overflowRollback
					) {
						return new CutoverPreconditionRefused({
							reason: "preconditions-failed",
						});
					}
					if (
						state.lastRollbackAtMs !== null &&
						$coolingRollback
					) {
						return new CutoverCooldownActive({
							nextAllowedAtMs: decodeEpochMs(
								$deadlineRollback),
							nowMs: cmd.nowMs,
						});
					}
					if ($full) {
						return new CutoverFlipLimitExceeded({
							swapsInWindow: windowed.swapsInWindow,
							maxSwapsPerWindow: state.policy.maxSwapsPerWindow,
						});
					}
					if ($ttlFloor) {
						return new CutoverPreconditionRefused({ reason: "ttl-not-lowered", });
					}
					if ($duration || $deadline) {
						return new CutoverPreconditionRefused({ reason: "preconditions-failed", });
					}
					return [
						new BudgetMigrationProposed({
							from: state.incumbent,
							to: cmd.to,
							reason: cmd.reason,
							proposedAtMs: cmd.nowMs,
							swapsInWindow: $proposalRecord,
							previousTtlSeconds: state.ttlSeconds,
						}),
					];
				}
			}
		},

BudgetMigrationProposed: (state, event) => {
			if (state._tag !== "Steady" && state._tag !== "RolledBack") {
				return state;
			}
			const windowed = decayFlipWindow(state, event.proposedAtMs);
			return {
				_tag: "TtlLowering",
				incumbent: state.incumbent,
				challenger: event.to,
				policy: state.policy,
				ttlSeconds: state.ttlSeconds,
				registeredTtlSeconds: event.previousTtlSeconds,
                proposedAtMs: event.proposedAtMs,
				swapsInWindow: $proposalReplay,
				flipWindowStartMs: windowed.flipWindowStartMs,
				lastCompletedAtMs: state.lastCompletedAtMs,
			};
		},

RollbackTrafficCutover: (state, cmd, ctx) => {
 if (ctx.version !== cmd.expectedVersion || ctx.version >= 9007199254740991 - 1) {
  return new CutoverPreconditionRefused({reason:"preconditions-failed",});
 }
 if(state._tag!=="TtlLowering" && state._tag!=="Ramping"){
  return new CutoverNotInProgress({phase:state._tag});
 }
 if($earlyRollback){
  return new CutoverPreconditionRefused({reason:"preconditions-failed",});
 }
 return [new CutoverRolledBack({
  restored:state.incumbent,
  reason:cmd.reason,
  rolledBackAtMs:cmd.rolledBackAtMs,
  restoredTtlSeconds:state.registeredTtlSeconds,
 }),];
},
CompleteTrafficCutover: (state, cmd, ctx) => {
 if(ctx.version!==cmd.expectedVersion || ctx.version >= 9007199254740991 - 1) {
 return new CutoverPreconditionRefused({reason:"preconditions-failed",});
 }

			if (state._tag !== "Ramping") {
				return new CutoverNotInProgress({ phase: state._tag });
			}
			if (state.targetWeightPercent !== 100) {
				return new CutoverPreconditionRefused({
					reason: "ramp-incomplete",
				});
			}
			if ($earlyCompletion) {
 return new CutoverPreconditionRefused({reason:"preconditions-failed",});
 }
 const nextWindow = swapsAfterCompletion(
				{
					swapsInWindow: state.swapsInWindow,
					flipWindowStartMs: state.flipWindowStartMs,
					policy: state.policy,
				},
				cmd.completedAtMs);
			return [
				new CutoverCompleted({
					incumbent: state.challenger,
					completedAtMs: cmd.completedAtMs,
					swapsInWindow: $completionRecord,
				}),
			];
		},

CutoverCompleted: (state, event) => {
			if (state._tag !== "Ramping") {
				return state;
			}
			const nextWindow = swapsAfterCompletion(
				{
					swapsInWindow: state.swapsInWindow,
					flipWindowStartMs: state.flipWindowStartMs,
					policy: state.policy,
				},
				event.completedAtMs);
			return {
				_tag: "Steady",lastRollbackAtMs:null,
				incumbent: event.incumbent,
				policy: state.policy,
				ttlSeconds: state.ttlSeconds,
				swapsInWindow: $completionReplay,
				flipWindowStartMs: nextWindow.flipWindowStartMs,
				lastCompletedAtMs: event.completedAtMs,
			};
		},
};`);
const patterns = new Map<string, ts.Node>();
function declarations(node: ts.Node, pattern: boolean) {
	if (
		(ts.isFunctionDeclaration(node) && node.name) ||
		ts.isPropertyAssignment(node)
	) {
		const key = node.name?.getText();
		if (
			key &&
			[
				"staleResolution",
				"ResolveTrafficCutoverReconciliation",
				"CutoverReconciliationRequired",
				"CutoverReconciliationResolved",
				"decayFlipWindow",
				"swapsAfterCompletion",
				"ProposeBudgetMigration",
				"BudgetMigrationProposed",
				"CompleteTrafficCutover",
				"RollbackTrafficCutover",
				"CutoverCompleted",
			].includes(key)
		) {
			if (pattern) patterns.set(key, node);
			else {
				const rule = patterns.get(key);
				ok(rule, key);
				match(rule, node);
				patterns.delete(key);
			}
		}
	}
	ts.forEachChild(node, (part) => declarations(part, pattern));
}
declarations(expected, true);
strictEqual(patterns.size, 11);
declarations(source, false);
strictEqual(patterns.size, 0);
const check = (script: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:20"], {
		encoding: "utf8",
		input: script,
	}).trim();
for (const [tag, ms] of [
	["Completed", "cooldownMs"],
	["Rollback", "rollbackCooldownMs"],
] as const) {
	const emit = translator(
		new Map(
			Object.entries({
				[`state.last${tag}AtMs`]: "last",
				[`state.policy.${ms}`]: "cooldown",
				"cmd.nowMs": "now",
				"cmd.completedAtMs": "completed",
				"cmd.rolledBackAtMs": "rolledBack",
				"state.proposedAtMs": "now",
				"state.ttlSeconds": "previous",
				"5": "5",
				"9007199254740": "9007199254740",
				"1000": "1000",
				"9007199254740991": "cap",
				nowMs: "t",
				"state.flipWindowStartMs": "start",
				"state.policy.flipWindowMs": "span",
				"windowed.swapsInWindow": "reserved",
				"state.policy.maxSwapsPerWindow": "limit",
				"decayed.swapsInWindow": "effective",
				"1": "1",
			}),
		),
	);
	const proof = read("StationArithmetic.smt2").replace(
		/@(\w+)/g,
		(_, key: string) => {
			const node = capture.get(
				`$${key === "waitDeadline" ? "deadline" : key}${["overflow", "cooling", "deadline"].includes(key) ? tag : ""}`,
			);
			ok(node, key);
			return emit(node);
		},
	);
	strictEqual(
		check(proof),
		"sat\nunsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat\nsat",
	);
	for (const [from, to] of [
		["(< completed now)", "false"],
		["(< rolledBack now)", "false"],
		["(< completed now)", "(<= completed now)"],
		["(< rolledBack now)", "(<= rolledBack now)"],
		["admitted (not blocked)", "admitted true"],
		["(not (<= previous 5))", "true"],
		["(not (> now (- cap (* previous 1000))))", "true"],
	] as const)
		strictEqual(check(proof.replace(from, to)).split("\n")[6], "sat", from);
	for (const [from, to] of [
		["(> last (- cap cooldown))", "false"],
		["(< now (+ last cooldown))", "(<= now (+ last cooldown))"],
		["(ite (decay now) 0 count)", "count"],
		["(>= reserved limit)", "(> reserved limit)"],
		["(+ effective 1)", "(+ effective 2)"],
		["(> (- t start) span)", "(>= (- t start) span)"],
	] as const)
		strictEqual(check(proof.replace(from, to)).split("\n")[1], "sat", from);
}
const ttlFloor = read("../dist/domain/stations/ids.js").match(
	/export const TtlSeconds = Schema\.Int\.check\(Schema\.isGreaterThanOrEqualTo\((\d+)\)\)/,
)?.[1];
ok(ttlFloor);
const ttlTerms = translator(
	new Map(
		Object.entries({
			"state.ttlSeconds": "previous",
			previousTtlSeconds: "previous",
			'command._tag !== "RecordTtlLowered"': "(not lowering)",
			'before._tag === "TtlLowering"': "beforeLowering",
			'after._tag === "Ramping"': "ramping",
			"command.evidence.previousTtlSeconds": "reported",
			"command.evidence.loweredTtlSeconds": "rival",
			"command.evidence.waitedSeconds": "waited",
			"before.registeredTtlSeconds": "previous",
			"after.ttlSeconds": "applied",
			"requestedTtl(before.registeredTtlSeconds)": "request",
			"after.targetWeightPercent": "weight",
			"0": "0",
			"cmd.evidence.previousTtlSeconds": "reported",
			"cmd.evidence.loweredTtlSeconds": "rival",
			"cmd.evidence.waitedSeconds": "waited",
			"state.registeredTtlSeconds": "previous",
			"requestedTtl(state.registeredTtlSeconds)": "request",
			"ttl.loweredTtlSeconds": "rival",
			"ttl.previousTtlSeconds": "reported",
			"ttl.waitedSeconds": "waited",
			"requestedTtl(ttl.previousTtlSeconds)": "(target reported)",
			"cmd.nowMs": "now",
			"9007199254740": "9007199254740",
			"9007199254740991": "9007199254740991",
			"1000": "1000",
			"event.previousTtlSeconds": "previous",
			"30": "30",
			"5": "5",
			"1": "1",
		}),
	),
);
const refusal = capture.get("$ttlFloor");
ok(refusal);
let request: string | undefined;
function policy(node: ts.Node) {
	if (
		ts.isPropertyAssignment(node) &&
		node.name.getText() === "lowTtlSeconds"
	) {
		ok(request === undefined && ts.isCallExpression(node.initializer));
		strictEqual(node.initializer.expression.getText(), "decodeTtlSeconds");
		const value = node.initializer.arguments[0];
		ok(value);
		strictEqual(value.getText(), "requestedTtl(event.previousTtlSeconds)");
		request = "target";
	}
	ts.forEachChild(node, policy);
}
policy(parse(read("../dist/domain/stations/model.js")));
ok(request);
const ids = parse(read("../dist/domain/stations/ids.js"));
const target = ids.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "requestedTtl",
);
const signature = parse(
	"export function requestedTtl(previousTtlSeconds){return $target;}",
).statements[0];
ok(target && signature);
match(signature, target);
function ttlGuards(n: ts.Node) {
	if (
		ts.isVariableDeclaration(n) &&
		n.name.getText() === "LoweredTtlEvidence"
	) {
		const pattern = parse(
			'const LoweredTtlEvidence=TtlObservation.check(Schema.makeFilter((ttl)=>$evidence,$metadata)).pipe(Schema.brand("LoweredTtlEvidence"));',
		).statements[0];
		ok(pattern && ts.isVariableStatement(pattern));
		const decl = pattern.declarationList.declarations[0];
		ok(decl);
		match(decl, n);
	}
	if (ts.isPropertyAssignment(n) && n.name.getText() === "loweredBeforeRamp") {
		const pattern = parse("const rule=({before,after,command})=>$loweredRule;")
			.statements[0];
		ok(pattern && ts.isVariableStatement(pattern));
		const rule = pattern.declarationList.declarations[0]?.initializer;
		ok(rule);
		match(rule, n.initializer);
	}
	if (ts.isPropertyAssignment(n) && n.name.getText() === "RecordTtlLowered") {
		const pattern = parse(`const h=(state,cmd,ctx)=>{
 if(ctx.version!==cmd.expectedVersion||ctx.version>=9007199254740991-1){return new CutoverPreconditionRefused({reason:"preconditions-failed",});}
 if(state._tag!=="TtlLowering"){return new CutoverNotInProgress({phase:state._tag});}
 if($priorMismatch){return new CutoverPreconditionRefused({reason:"ttl-not-lowered",});}
 if($tooSoon)return new CutoverPreconditionRefused({reason:"ttl-wait-insufficient",});
 if($wrongTarget){return new CutoverPreconditionRefused({reason:"ttl-not-lowered",});}
 return [new CutoverTtlLowered({ttlSeconds:cmd.evidence.loweredTtlSeconds,}),];
 };`).statements[0];
		ok(pattern && ts.isVariableStatement(pattern));
		const handler = pattern.declarationList.declarations[0]?.initializer;
		ok(handler);
		match(handler, n.initializer);
	}
	ts.forEachChild(n, ttlGuards);
}
ttlGuards(ids);
ttlGuards(source);
const duration = capture.get("$duration"),
	deadline = capture.get("$deadline");
ok(duration && deadline);
strictEqual(duration.getText(), "state.ttlSeconds > 9007199254740");
strictEqual(
	deadline.getText(),
	"cmd.nowMs > 9007199254740991 - state.ttlSeconds * 1000",
);
const ttl = read("StationTtl.smt2")
	.replace("@duration", ttlTerms(duration))
	.replace("@deadline", ttlTerms(deadline))
	.replace("@floor", ttlFloor)
	.replace("@blocked", ttlTerms(refusal))
	.replace(/@(\w+)/g, (_, key: string) => {
		const node = capture.get(`$${key}`);
		ok(node, key);
		return ttlTerms(node);
	});
strictEqual(check(ttl), "sat\nunsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(> previous 9007199254740)", "false"],
	["(> previous 9007199254740)", "(>= previous 9007199254740)"],
	["(> now (- 9007199254740991 (* previous 1000)))", "false"],
	[
		"(> now (- 9007199254740991 (* previous 1000)))",
		"(>= now (- 9007199254740991 (* previous 1000)))",
	],
	["(- 9007199254740991 (* previous 1000))", "(- 9007199254740991 previous)"],
] as const)
	strictEqual(check(ttl.replace(from, to)).split("\n")[6], "sat", from);
for (const [from, to] of [
	["(= applied request)", "true"],
	["(= weight 0)", "true"],
	["(= applied rival)", "true"],
	["(not lowering)", "false"],
	["(<= previous 5)", "false"],
	["(- previous 1)", "previous"],
	["(ite (> previous 30) 30", "(ite (> previous 30) 29"],
	["(>= x 5)", "(>= x 6)"],
	["(distinct rival request)", "(>= rival reported)"],
	["(distinct reported previous)", "false"],
	["(< waited previous)", "(<= waited previous)"],
	["(= rival (target reported))", "(< rival reported)"],
] as const)
	strictEqual(check(ttl.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Station TTL admission and maximal strict decrease under the 30 second cap proved",
);

const clockTerm = translator(
	new Map(
		Object.entries({
			"state.lastCompletedAtMs": "last",
			"state.lastRollbackAtMs": "rollback",
			"state.proposedAtMs": "proposed",
			resolvedAtMs: "resolved",
			null: "(- 1)",
		}),
	),
);
const postResolution = translator(
	new Map(
		Object.entries({
			"state.lastCompletedAtMs": "resolved",
			"state.lastRollbackAtMs": "retained",
			"state.policy.cooldownMs": "cooldown",
			"state.policy.rollbackCooldownMs": "recovery",
			"cmd.nowMs": "now",
			"9007199254740991": "cap",
		}),
	),
);
const reconciliation = read("Reconciliation.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		const node = capture.get(`$${key}`);
		ok(node, key);
		return key === "stale" || key === "retained"
			? clockTerm(node)
			: postResolution(node);
	},
);
strictEqual(
	check(reconciliation),
	"sat\nunsat\nsat\nsat\nsat\nunsat" + "\nsat".repeat(5),
);
for (const [a, b] of [
	["(< resolved proposed)", "false"],
	["(< resolved last)", "false"],
	["(< resolved rollback)", "false"],
	["(< resolved rollback)", "(<= resolved rollback)"],
	["retained () Int rollback", "retained () Int (- 1)"],
] as const)
	strictEqual(check(reconciliation.replace(a, b)).split("\n")[1], "sat", a);
console.log(
	"Reconciliation clock and rollback cooldown preservation proved with five mutations",
);

const requested = capture.get("$target");
ok(requested);
verifyTtlHistory(ttlFloor, ttlTerms(requested), ttlTerms(refusal));

export const stationWindow = read("StationWindow.smt2").replace(
	/@(\w+)/g,
	(_, key: string) => {
		const node = capture.get(`$${key}`);
		ok(node, key);
		const clock =
			key === "proposalReplay"
				? "incomingProposal"
				: key === "completionReplay"
					? "completed"
					: "commandTime";
		return translator(
			new Map(
				Object.entries({
					nowMs: "t",
					"state.flipWindowStartMs": "start",
					"state.policy.flipWindowMs": "span",
					"decayed.swapsInWindow": "effective",
					"state.swapsInWindow": "swapsInWindow",
					"windowed.swapsInWindow": `(decayed ${clock})`,
					"nextWindow.swapsInWindow": `(completedCount ${clock})`,
					"event.swapsInWindow": "count",
					"1": "1",
				}),
			),
		)(node);
	},
);
for (const [from, to] of [
	["(> resolved (- cap cooldown))", "false"],
	["(> retained (- cap recovery))", "false"],
	["(< now (+ resolved cooldown))", "(<= now (+ resolved cooldown))"],
	["(< now (+ retained recovery))", "(<= now (+ retained recovery))"],
	["(ite (= refusal 2) (+ resolved cooldown)", "(ite (= refusal 2) now"],
	["(ite (= refusal 4) (+ retained recovery)", "(ite (= refusal 4) now"],
	["(distinct retained (- 1))", "true"],
	["(ite completionOver 1", "(ite completionOver 2"],
] as const) {
	ok(reconciliation.includes(from), from);
	strictEqual(
		check(reconciliation.replace(from, to)).split("\n")[5],
		"sat",
		from,
	);
}
console.log(
	"Post-resolution cooldown precedence, overflow refusal and returned timestamps agree with the compiled proposal",
);
