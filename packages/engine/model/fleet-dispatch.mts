import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { admissionContext } from "../../internal/economics/backend-routing/model/check-admission.mts";
import { dispatchContext } from "./mailbox.mts";

ok(admissionContext);
const guards = admissionContext
	.replace("(set-logic QF_LIA)", "")
	.replaceAll(/^\(declare-const (writer|optimal) Bool\)$/gm, "")
	.replaceAll(
		/\b(first|second|cost|minimum|ceiling|resource|provider)\b/g,
		"fleet_$1",
	);
const candidate = guards.match(
	/^\(define-fun impl_candidate \(\) Bool (.*)\)$/m,
)?.[1];
ok(candidate);
const witness = readFileSync(
	new URL("FleetWitness.smt2", import.meta.url),
	"utf8",
).replace("@candidate", candidate);
const proof = [
	dispatchContext,
	guards,
	witness,
	readFileSync(new URL("FleetDispatch.smt2", import.meta.url), "utf8"),
].join("\n");
const verify = (body: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:45"], {
		input: body,
		encoding: "utf8",
	}).trim();
const scan = [dispatchContext, guards, witness].join("\n");
strictEqual(verify(scan), "unsat\nunsat\nsat\nsat\nunsat");
for (const [from, to, index] of [
	["(and measuredLagPresent reportedLossSafe)", "measuredLagPresent", 1],
	["(and measuredLagPresent reportedLossSafe)", "reportedLossSafe", 1],
	["(= measuredLag loss)", "true", 1],

	["(or witnessed (acceptsAt fleetSize))", "witnessed", 1],
	["(or witnessed (acceptsAt fleetSize))", "(acceptsAt fleetSize)", 1],
	["eligible (select candidateEligible i))", "eligible true)", 1],
	[
		"measuredLag (select candidateLag i)))",
		"measuredLag (select candidateLag (+ i 1))))",
		1,
	],
	[
		"(and witnessed (select candidateMatches fleetPick))",
		"(select candidateMatches fleetPick)",
		4,
	],
	[
		"(select candidateLag fleetPick)",
		"(select candidateLag (+ fleetPick 1))",
		4,
	],
] as const)
	strictEqual(
		verify(scan.replaceAll(from, to)).split("\n")[index],
		"sat",
		from,
	);
strictEqual(
	verify(proof),
	"unsat\nunsat\nsat\nsat\nunsat\nunsat\nsat\nsat\nsat\nsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(= tick observed)", "true"],
	["(= admitted admission)", "true"],
	["(not impl_epoch)", "true"],
	["(not impl_unsafeLoss)", "true"],
	["(not impl_lag)", "true"],
	["(not impl_current)", "true"],
	["(not impl_time)", "true"],
	["(not impl_noTarget)", "true"],
	["(not impl_noPath)", "true"],
	["(not impl_noLag)", "true"],
	["(= fenced fencing)", "true"],
	["impl_candidate (not impl_current)", "true (not impl_current)"],
	["impl_exact))", "true))"],
] as const)
	strictEqual(verify(proof.replace(from, to)).split("\n")[5], "sat", from);
console.log(
	"Fleet guards authorize the same target, observation, loss window and writer epoch at dispatch",
);
