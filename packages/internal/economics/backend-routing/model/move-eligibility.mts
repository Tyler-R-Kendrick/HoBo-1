import { ok } from "node:assert/strict";
import { body, capture, parse, solve, translate } from "./move-binding.mts";

const get = capture(
	`const observed=parseMoveSnapshot(snapshot);
if(observed.workload!==route.workload||now<route.changedAtMs)throw new Error("Invalid workload or clock regression");
const offers=observed.offers.map((o)=>({...o,capabilities:[...new Set(o.capabilities)].sort()})).sort((a,b)=>(a.id<b.id?-1:a.id>b.id?1:0));
if(new Set(offers.map((o)=>o.id)).size!==offers.length)throw new Error("Duplicate route candidate");
const required=[...new Set(observed.required)].sort();
const incumbent=offers.find((o)=>o.id===route.target);
if(!incumbent||incumbent.endpointDigest!==route.targetDigest)throw new Error("Current endpoint does not match evidence");
const evaluated=offers.map((target)=>{
const stale=$stale;
const remainingCreditsMicros=$credit;
const net=$net;
const missing=required.filter((k)=>!target.capabilities.includes(k));
const lost=incumbent.capabilities.filter((k)=>!target.capabilities.includes(k));
const reasons=[$aged&&"stale",$unverified&&"unverified",$unhealthy&&"unhealthy",$over&&"above-cap",$absent&&"missing-capabilities",].filter((r)=>r!==false);
const endpointUrl=endpointFor(target.id);
if(routeEndpointDigest(endpointUrl)!==target.endpointDigest)throw new Error("Endpoint identity changed");
return {target,endpointUrl,estimatedMonthlyCostMicros:target.estimatedMonthlyCostMicros,remainingCreditsMicros,healthy:target.healthy,net,stale,reasons,lost,missing,};
});
const current=evaluated.find((x)=>x.target===incumbent);
if(!current)throw new Error("Incumbent absent");
const eligible=evaluated.filter((x)=>!x.reasons.length);
const hold=$hold;`,
	body("inspect").slice(0, 12),
);
const lift = translate({
	"0": "0",
	now: "now",
	"target.observedAtMs": "sample",
	"observed.maxAgeMs": "age",
	"target.validUntilMs": "expiry",
	"target.creditExpiresAtMs": "end",
	"target.remainingCreditsMicros": "balance",
	"target.estimatedMonthlyCostMicros": "cost",
	remainingCreditsMicros: "funds",
	net: "net",
	stale: "stale",
	"target.verified": "verified",
	"target.healthy": "healthy",
	"observed.budgetCeilingMicros": "cap",
	"missing.length": "missing",
	"route.changedAtMs": "prior",
	"observed.holdMs": "delay",
});
const term = (key: string) => lift(get(key));
const proof = `(set-logic QF_LIA)
${["now", "sample", "age", "expiry", "end", "balance", "cost", "cap", "missing", "prior", "delay"].map((name) => `(declare-const ${name} Int)(assert (<= 0 ${name} 9007199254740991))`).join("\n")}
(declare-const verified Bool)(declare-const healthy Bool)
(assert (and (> age 0)(>= now prior)))
(define-fun stale () Bool ${term("stale")})
(define-fun funds () Int ${term("credit")})
(define-fun net () Int ${term("net")})
(define-fun hold () Bool ${term("hold")})
(define-fun eligible () Bool (not (or ${["aged", "unverified", "unhealthy", "over", "absent"].map(term).join(" ")})))
(define-fun live () Bool (and (<= sample now) (< now (+ sample age)) (< now expiry)))
(define-fun discounted () Int (ite (>= now end) cost (ite (< balance cost) (- cost balance) 0)))
(push)(assert (and eligible (not hold) (= now end) (= net cap)))(check-sat)(pop)
(push)(assert (and (not eligible) hold (= now expiry)))(check-sat)(pop)
(assert (not (and
 ${lift.bounds()}
 (= stale (not live)) (= funds (ite (>= now end) 0 balance)) (= net discounted)
 (= hold (< now (+ prior delay)))
 (= eligible (and live verified healthy (<= discounted cap) (= missing 0)))
 (<= 0 net cost)
 (<= (- 9007199254740991) (- now sample) 9007199254740991)
 (<= (- 9007199254740991) (- cost funds) 9007199254740991))))
(check-sat)`;
solve(proof, "sat\nsat\nunsat");
for (const key of [
	"stale",
	"credit",
	"net",
	"hold",
	"aged",
	"unverified",
	"unhealthy",
	"over",
	"absent",
]) {
	const original = term(key);
	const mutant = proof.replace(
		key === "aged" ? "(or stale " : original,
		key === "aged"
			? "(or false "
			: ["credit", "net"].includes(key)
				? "0"
				: "false",
	);
	ok(mutant !== proof, key);
	solve(mutant.replace(/^\(push\).*$/gm, ""), "sat");
}

const altered = capture(
	"const net=$net;",
	parse("const net=(cost+funds)-funds-funds;").statements,
);
const arithmetic = translate({ cost: "cost", funds: "funds" });
const rounded = arithmetic(altered("net"));
solve(
	`(set-logic QF_LIA)
(declare-const cost Int)(declare-const funds Int)
(assert (and (= cost 9007199254740991) (= funds 2)))
(assert (= ${rounded} (- cost funds)))
(check-sat)
(assert ${arithmetic.bounds()})
(check-sat)`,
	"sat\nunsat",
);
