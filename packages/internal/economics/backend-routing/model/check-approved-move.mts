import "./move-journal.mts";
import "./move-evidence.mts";
import "./move-authorization.mts";
import "./move-selection.mts";
import "./move-eligibility.mts";
import "./approval-capacity.mts";
import { execFileSync } from "node:child_process";

const model = `(set-logic QF_LIA)
(declare-const before Int)
(declare-const now Int)
(declare-const expiry Int)
(declare-const hold Int)
(declare-const cap Int)
(declare-const minimum Int)
(declare-const cost Int)
(declare-const price Int)
(declare-const credit Int)
(declare-const grantEnd Int)
(declare-const version Int)
(declare-const signedVersion Int)
(declare-const stateful Bool)
(declare-const fresh Bool)
(declare-const verified Bool)
(declare-const qualified Bool)
(declare-const owner Bool)
(declare-const sameEvidence Bool)
(declare-const healthyIncumbent Bool)
(declare-const compliantIncumbent Bool)
(declare-const recovery Bool)
(assert (and (>= now before) (>= before 0) (>= hold 0) (>= cap 0) (>= minimum 0)
 (>= cost 0) (>= price 0) (>= credit 0) (>= version 0)))
(define-fun available () Int (ite (< now grantEnd) credit 0))
(define-fun net () Int (ite (> price available) (- price available) 0))
(define-fun cheaper () Bool (and (< net cost) (>= (- cost net) minimum)))
(define-fun ordinary () Bool (and healthyIncumbent compliantIncumbent (<= cost cap) (not recovery)))
(define-fun eligible () Bool (and fresh verified qualified (<= net cap) (not stateful)))
(define-fun requested () Bool (and eligible (>= (- now before) hold) (or (not ordinary) cheaper)))
(define-fun allowed () Bool (and requested sameEvidence owner (< now expiry) (= version signedVersion)))
(define-fun revision () Int (ite allowed (+ version 1) version))
(push)
(assert (and allowed ordinary (> minimum 0) (> hold 0) (> credit 0) (= now grantEnd)))
(check-sat)
(pop)
(push)
(assert (and (>= now grantEnd) (distinct net price)))
(check-sat)
(pop)
(push)
(assert (and (distinct revision version) (or stateful (not fresh) (not verified) (not qualified) (> net cap))))
(check-sat)
(pop)
(push)
(assert (and (distinct revision version) (or (< now (+ before hold)) (and ordinary (or (>= net cost) (> (+ minimum net) cost))))))
(check-sat)
(pop)
(push)
(assert (and allowed (or (not sameEvidence) (not owner) (>= now expiry) (distinct version signedVersion) (= revision signedVersion))))
(check-sat)
(pop)
`;
function check(input: string, expected: string) {
	const output = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		encoding: "utf8",
		input,
	}).trim();
	if (output !== expected)
		throw new Error(`Route safety check failed: ${output}`);
}
const expected = "sat\nunsat\nunsat\nunsat\nunsat";
check(model, expected);
for (const [before, after, index] of [
	["(< now grantEnd)", "(<= now grantEnd)", 1],
	["(not stateful)", "true", 2],
	["fresh verified qualified", "fresh qualified", 2],
	["(>= (- now before) hold)", "true", 3],
	["(>= (- cost net) minimum)", "true", 3],
	["requested sameEvidence owner", "requested owner", 4],
	["(= version signedVersion)", "true", 4],
	["(< now expiry)", "(<= now expiry)", 4],
] as const) {
	const mutant = expected.split("\n");
	mutant[index] = "sat";
	check(model.replace(before, after), mutant.join("\n"));
}
console.log(
	"Approved moves: 4 safety obligations proved, 8 unsafe mutations exposed.",
);
