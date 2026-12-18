import { execFileSync } from "node:child_process";

const proof = `(set-logic QF_LIA)
(declare-const gross Int)
(declare-const funded Int)
(declare-const credit Int)
(declare-const transfer Int)
(declare-const overlap Int)
(declare-const extra Int)
(declare-const prior Int)
(declare-const baseline Int)
(declare-const candidate Int)
(declare-const day Int)
(assert (and (<= 0 funded) (<= funded gross) (<= 0 credit)
             (<= 0 transfer) (<= 0 overlap) (<= 0 extra)
             (<= 0 prior) (< prior day)))
(define-fun spent () Int (ite (< credit funded) credit funded))
(define-fun net () Int (+ (- gross spent) transfer overlap))
(define-fun after () Int (+ (- gross spent) (+ transfer extra) overlap))
(define-fun crossing () Int
 (ite (> candidate baseline) 0 (ite (= prior 0) day prior)))
(check-sat)
(push)
(assert (or (< spent 0) (> spent credit) (> spent funded)
            (< net (+ transfer overlap)) (not (= (+ spent net) (+ gross transfer overlap)))))
(check-sat)
(pop)
(push)
(assert (not (= (- after net) extra)))
(check-sat)
(pop)
(push)
(assert (or (not (= (= crossing 0) (> candidate baseline)))
            (and (> crossing 0) (> prior 0) (not (= crossing prior)))
            (and (> crossing 0) (= prior 0) (not (= crossing day)))))
(check-sat)
(pop)
`;
function check(input: string, expected: string) {
	const result = execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		encoding: "utf8",
		input,
	}).trim();
	if (result !== expected) throw new Error(result);
}
const expected = "sat\nunsat\nunsat\nunsat";
check(proof, expected);
for (const [guard, change, index] of [
	["(< credit funded)", "(> credit funded)", 1],
	["(+ transfer extra)", "transfer", 2],
	["(ite (> candidate baseline)", "(ite (>= candidate baseline)", 3],
] as const) {
	const mutant = expected.split("\n");
	mutant[index] = "sat";
	check(proof.replace(guard, change), mutant.join("\n"));
}
console.log(
	"Placement costs: credit conservation, transfer sensitivity and break-even step proved; three mutations exposed.",
);
