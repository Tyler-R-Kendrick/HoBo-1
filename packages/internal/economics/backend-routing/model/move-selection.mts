import { ok } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { body, capture, parse, solve, translate } from "./move-binding.mts";

const choose = capture(
	`const recommend=()=>{
 if($stateful)return {status:"migration-required"};
 if($evidence)return {status:"incumbent-evidence-required"};
 if($empty)return {status:"no-eligible-target"};
 if($hold)return {status:"hold"};
 if($undo){
 const previous=eligible.find((x)=>$match);
 return previous?{status:"approval-required",selected:previous.target,cause:"undo",}:{status:"recovery-unavailable"};
 }
 const best=selectBudgetTarget({offers:eligible,budgetCeilingMicros:observed.budgetCeilingMicros,incumbent,minSavingsToSwitchMicros:$floor,});
 if(best.selected.target===incumbent)return {status:best.reason==="incumbent-held-hysteresis"?"minimum-saving":"stay",};
 const cause=$cause;
 return {status:"approval-required",selected:best.selected.target,cause,};
};
const recommendation=recommend();
const selected=recommendation.selected;`,
	body("inspect").slice(12, 15),
);
const budget = parse(
	readFileSync(new URL("../dist/budget-target.js", import.meta.url), "utf8"),
);
const rank = capture(
	`export function selectBudgetTarget(input){
 requireMicros(input.budgetCeilingMicros,"budgetCeilingMicros");
 const minSavings=input.minSavingsToSwitchMicros??0;
 requireMicros(minSavings,"minSavingsToSwitchMicros");
 const prices=new Map(input.offers.map((offer)=>[offer,netOfferMicros(offer)]));
 const healthy=input.offers.filter((offer)=>offer.healthy);
 const scored=healthy.map((offer)=>{
 const netCostMicros=prices.get(offer);
 if(netCostMicros===undefined)throw new RangeError("unpriced offer");
 return {offer,netCostMicros};
 }).filter((entry)=>entry.netCostMicros<=input.budgetCeilingMicros)
 .sort((left,right)=>{
 if(left.netCostMicros!==right.netCostMicros){return $price;}
 return ($credit);
 });
 const best=scored[0];
 if(best===undefined){
 if(healthy.length===0){throw new BudgetRouterError({reason:"no-healthy-offers",message:"No hosting offer is healthy",});}
 throw new BudgetRouterError({reason:"budget-exhausted",message:"Every healthy hosting offer exceeds the budget ceiling",});
 }
 const incumbent=input.incumbent!==undefined?scored.find((entry)=>entry.offer.target===input.incumbent):undefined;
 if(incumbent!==undefined&&incumbent.offer.target!==best.offer.target&&$keep){
 return {selected:incumbent.offer,fallback:best.offer,netCostMicros:incumbent.netCostMicros,reason:"incumbent-held-hysteresis",};
 }
 const fallback=scored[1];
 return {selected:best.offer,fallback:fallback?.offer,netCostMicros:best.netCostMicros,reason:best.offer.remainingCreditsMicros>0?"credits-preferred":"lowest-cost-within-budget",};
}
function requireMicros(value,field){
 if(!Number.isSafeInteger(value)||value<0)throw new TypeError(\`\${field} must be a non-negative safe integer in micros\`);
}
export function netOfferMicros(offer){
 if(offer.target===null||typeof offer.target!=="object"||Array.isArray(offer.target))throw new TypeError("budget offer requires its target object");
 requireMicros(offer.estimatedMonthlyCostMicros,"estimatedMonthlyCostMicros");
 requireMicros(offer.remainingCreditsMicros,"remainingCreditsMicros");
 return $net;
}`,
	budget.statements.slice(1),
);
const lift = translate({
	"observed.stateful": "stateful",
	"current.stale": "stale",
	"incumbent.verified": "verified",
	"eligible.length": "someEligible",
	hold: "hold",
	intent: "intent",
	'"undo"': "1",
	"x.target.id": "id",
	"route.previous": "previous",
	"x.target.endpointDigest": "endpoint",
	"route.previousDigest": "original",
	"observed.minimumSavingMicros": "minimum",
	"1": "1",
	"0": "0",
	"incumbent.healthy": "healthy",
	"current.missing.length": "missing",
	"current.net": "old",
	"observed.budgetCeilingMicros": "cap",
	'"health"': "1",
	'"capability"': "2",
	'"budget"': "3",
	'"lower-estimate"': "4",
	"left.netCostMicros": "a",
	"right.netCostMicros": "b",
	"left.offer.remainingCreditsMicros": "ca",
	"right.offer.remainingCreditsMicros": "cb",
	"incumbent.netCostMicros": "old",
	"best.netCostMicros": "a",
	minSavings: "threshold",
	"offer.estimatedMonthlyCostMicros": "gross",
	"offer.remainingCreditsMicros": "ca",
});
const guard = (k: string) => lift(choose(k));
const score = (k: string) => lift(rank(k));
const refusalNames = ["stateful", "evidence", "empty", "hold"];
const refusals = refusalNames.map(
	(key, i) => `(define-fun reject${i} () Bool ${guard(key)})`,
);
const proof = `(set-logic QF_LIA)
${["stateful", "stale", "verified", "someEligible", "hold", "healthy", "missing", "same"].map((k) => `(declare-const ${k} Bool)`).join("\n")}
${["intent", "id", "previous", "endpoint", "original", "minimum", "old", "cap", "a", "b", "ca", "cb", "gross"].map((k) => `(declare-const ${k} Int)(assert (<= 0 ${k} 9007199254740991))`).join("\n")}
(assert (and (<= intent 1)(<= a cap)(<= b cap)))
${refusals.join("\n")}
(define-fun refusal () Int (ite reject0 1 (ite reject1 2 (ite reject2 3 (ite reject3 4 0)))))
(define-fun admitted () Bool (= refusal 0))
(define-fun valid () Bool (and healthy (not missing) (<= old cap)))
(define-fun threshold () Int ${guard("floor")})
(define-fun keep () Bool ${score("keep")})
(define-fun cause () Int ${guard("cause")})
(define-fun undo () Bool ${guard("undo")})
(define-fun diff () Int (ite (= a b) ${score("credit")} ${score("price")}))
(define-fun switch () Bool (and admitted (not undo) (not same) (not (and valid keep))))
(define-fun restore () Bool (and admitted undo ${guard("match")}))
(assert (=> (and valid (not undo)) (<= a old)))
(assert (=> same (and valid (= a old))))
(push)(assert (and switch valid (= minimum (- old a))))(check-sat)(pop)
(push)(assert (and restore hold))(check-sat)(pop)
(push)(assert (and restore valid (> a old)))(check-sat)(pop)
(push)(assert (and admitted valid (not same) (= old a) (= minimum 0) (not switch)))(check-sat)(pop)
(assert (not (and
 (= reject0 stateful)
 (= reject1 (or stale (not verified)))
 (= reject2 (not someEligible))
 (= reject3 hold)
 (= (= refusal 1) stateful)
 (= (= refusal 2) (and (not stateful) (or stale (not verified))))
 (= (= refusal 3) (and (not stateful) (not stale) verified (not someEligible)))
 (= (= refusal 4) (and (not stateful) (not stale) verified someEligible hold))
 (= admitted (and (not stateful) verified (not stale) someEligible (not hold)))
 (= ${score("net")} (ite (>= ca gross) 0 (- gross ca)))
 ${lift.bounds()}
 (= (< diff 0) (or (< a b) (and (= a b) (> ca cb))))
 (= (= diff 0) (and (= a b) (= ca cb)))
 (<= (- 9007199254740991) diff 9007199254740991)
 (= restore (and admitted (= intent 1) (= id previous) (= endpoint original)))
 (= switch (and admitted (= intent 0) (or (not valid) (and (< a old) (>= (- old a) minimum)))))
 (= (= cause 1) (not healthy))
 (= (= cause 2) (and healthy missing))
 (= (= cause 3) (and healthy (not missing) (> old cap)))
 (= (= cause 4) valid))))
(check-sat)`;
solve(proof, "sat\nunsat\nsat\nsat\nunsat");
for (const [term, mutant] of [
	[score("price"), "(- b a)"],
	[score("credit"), "(- ca cb)"],
	[guard("match"), "(= id previous)"],
	[guard("floor"), "minimum"],
	[guard("cause"), "4"],
	[score("keep"), "false"],
] as const) {
	const changed = proof.replace(term, mutant);
	ok(changed !== proof);
	solve(changed.replace(/^\(push\).*$/gm, ""), "sat");
}

for (const [i, term] of refusals.entries()) {
	const j = (i + 1) % refusals.length;
	const other = refusals[j],
		first = refusalNames[i],
		second = refusalNames[j];
	ok(other && first && second);
	const swapped = proof
		.replace(term, `(define-fun reject${i} () Bool ${guard(second)})`)
		.replace(other, `(define-fun reject${j} () Bool ${guard(first)})`);
	solve(swapped.replace(/^\(push\).*$/gm, ""), "sat");
}
const reversed = proof.replace(
	"(ite reject0 1 (ite reject1 2",
	"(ite reject1 2 (ite reject0 1",
);
solve(reversed.replace(/^\(push\).*$/gm, ""), "sat");
const order = `(set-logic QF_LIA)
${["x", "y", "z", "u", "v", "w", "i", "j", "k"].map((n) => `(declare-const ${n} Int)`).join("\n")}
(declare-const scanned Int)
(declare-const earlierCount Int)
(declare-const keepNext Bool)
(assert (<= 0 earlierCount scanned 4294967294))
(define-fun survivors () Int (ite keepNext (+ earlierCount 1) earlierCount))
(define-fun present ((n Int)) Bool (and (>= n 0) (< n earlierCount)))
(define-fun compare ((a Int)(ca Int)(b Int)(cb Int)) Int (ite (= a b) ${score("credit")} ${score("price")}))
(define-fun precedes ((a Int)(ca Int)(p Int)(b Int)(cb Int)(q Int)) Bool
 (let ((d (compare a ca b cb))) (or (< d 0)(and (= d 0)(<= p q)))))
(define-fun first () Bool (precedes x u i y v j))
(define-fun earlier () Bool (precedes x u i z w k))
(define-fun update () Bool (precedes y v j x u i))
(define-fun best () Int (ite update y x))
(define-fun balance () Int (ite update v u))
(define-fun position () Int (ite update j i))
(define-fun take () Bool (and keepNext (or (= earlierCount 0) update)))
(define-fun retainedCost () Int (ite take y x))
(define-fun retainedCredit () Int (ite take v u))
(define-fun retainedIndex () Int (ite take earlierCount i))
(push)(assert (and (not keepNext) (present i) (< y x) update (not take)))(check-sat)(pop)
(push)(assert (and keepNext (= earlierCount 0) (< x y) (not update) take))(check-sat)(pop)
(push)(assert (and keepNext (present i) (= x y) (= u v) (= j earlierCount) first (not update)))(check-sat)(pop)
(push)(assert (and (not keepNext) (= scanned 4294967294) (present i)))(check-sat)(pop)
(push)(assert (and update (= x y) (= u v) (< j i) earlier))(check-sat)(pop)
(push)(assert (and first (< x y) (< u v) (> i j)))(check-sat)(pop)
(push)(assert (and update (= x y) (> v u) (> j i)))(check-sat)(pop)
(assert (not (and
 (= (> survivors 0) (or (> earlierCount 0) keepNext))
 (=> (not keepNext) (and (= retainedIndex i) (= retainedCost x) (= retainedCredit u)))
 (=> (and keepNext (= earlierCount 0))
  (and (= retainedIndex 0) (= retainedCost y) (= retainedCredit v)))
 (=> (and (present i) (= j earlierCount))
  (and (<= 0 retainedIndex) (< retainedIndex survivors)
   (=> earlier (precedes retainedCost retainedCredit retainedIndex z w k))
   (=> keepNext (precedes retainedCost retainedCredit retainedIndex y v j))))
 (<= earlierCount survivors (+ scanned 1) 4294967295)
 (=> (not keepNext) (= survivors earlierCount))
 (=> keepNext (= survivors (+ earlierCount 1)))
 (=> (and keepNext (present i) (= j earlierCount) (= x y) (= u v))
 (and first (not update) (= position i) (< position survivors)))
 (=> (and (present i) (= j earlierCount) keepNext)
 (and (<= 0 position) (< position survivors)))
 (precedes x u i x u i)
 (or first update)
 (= (and first update) (and (= x y)(= u v)(= i j)))
 (=> (and first (precedes y v j z w k)) earlier)
 (= first (or (< x y)(and (= x y)(or (> u v)(and (= u v)(<= i j))))))
 (=> earlier (precedes best balance position z w k))
 (precedes best balance position y v j)
 (=> earlier (<= best z))
 (<= best y))))
(check-sat)`;
const batch = [order];
for (const [from, to] of [
	["(ite keepNext (+ earlierCount 1) earlierCount)", "(+ earlierCount 1)"],
	["(ite keepNext (+ earlierCount 1) earlierCount)", "earlierCount"],
	[
		"(and keepNext (or (= earlierCount 0) update))",
		"(or (= earlierCount 0) update)",
	],
	["(or (= earlierCount 0) update)", "update"],
	["(ite take earlierCount i)", "(ite take scanned i)"],
	["(<= p q)", "(>= p q)"],
	["(ite update y x)", "(ite update x y)"],
	["(ite update v u)", "u"],
	["(ite update j i)", "j"],
] as const) {
	const changed = order.replace(from, to);
	ok(changed !== order);
	batch.push(changed.replace(/^\(push\).*$/gm, ""));
}
solve(
	batch.join("\n(reset)\n"),
	"sat\n".repeat(7) + "unsat" + "\nsat".repeat(batch.length - 1),
);
