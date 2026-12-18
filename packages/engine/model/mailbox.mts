import { ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { verifyCompiler } from "../../internal/economics/routing/model/compiler.mts";
import { verifyFrontier } from "../../internal/economics/routing/model/frontier.mts";
import { bind, parse } from "../../internal/economics/routing/model/syntax.mts";

const holes = new Map<string, ts.Node>();
const read = (path: string) =>
	readFileSync(new URL(path, import.meta.url), "utf8");
bind(
	parse(`import { admitFleetTransition, parseNetwork, quoteNetwork, route, } from "@hobo/economics-backend-routing/network";
import { compareDecimal, parseComparisonRequest, parseDecimal, } from "@hobo/economics-calculator";
import { isJsonObject, } from "@hobo/economics-pricing";
function evidenceField(key,value){
 if($transformed)throw new RangeError("transformed routing evidence");
 if($missingSlot)throw new RangeError("missing routing evidence");
 if($array ? $irregular : $exotic)throw new RangeError("invalid routing evidence");
 return value;
}
function parsePricedObservation(observation, currency) {
    const { revision, expires, fleet } = observation;
    if ($invalid)
        throw new RangeError("invalid routing revision or expiration");
    const network = parseNetwork(observation.network);
    const pricing = parseComparisonRequest(observation.pricing);
    if ($time ||
        pricing.offers.some((o) => $different))
        throw new RangeError("inconsistent quote time or currency");
    if (pricing.budget !== undefined) {
        const budget = parseDecimal(pricing.budget);
        if (!budget ||
            compareDecimal(budget, {
                coefficient: BigInt(network.budgetMicros),
                scale: $digits,
            }) !== 0)
            throw new RangeError("inconsistent budget");
    }
    if ($missing)
        throw new RangeError("price every reservation");
    return { network: quoteNetwork(network, pricing), revision, expires, fleet };
}
export function routingActor(fleetId, currency, ports) {
    if (!fleetId || !currency)
        throw new RangeError("missing routing scope");
    const commit = ports.journal(fleetId);
    let tail = Promise.resolve();
    async function processObservation(signal) {
        const { network, revision, expires, fleet } = parsePricedObservation(signal, currency);
        const stamp = { revision, observed: network.now };
        const validUntil = network.resources.reduce((until, r) => Math.min(until, $expiry), expires);
        function current(lower) {
            const now = ports.now();
return $valid ? now : undefined;
        }
        const decision = route(network);
        async function hold(reason) {
            await commit({ ...stamp, kind: "hold" });
            return { status: "held", reason, decision };
        }
if($reject)
            return hold(decision.status);
        const checked = current(network.now);
if($stale)
            return hold("expired");
if($writer)
            return hold("writer requires fenced transition");
if($veto)
            return hold("fleet veto");
        const plan = decision.plan;
        const payload = $payload;
if ($hasFleet)
 payload.fleet = $authorization;
const evidence = JSON.stringify(payload,evidenceField);
await commit({ ...stamp, kind: "reserve", evidence });
if($expired) {
            await commit({ kind: "settle", revision, evidence, success: false });
            return {
                status: "held",
                reason: "expired before apply",
                decision,
            };
        }
        const action = { ...payload, evidence };
const receipt = await ports.apply(structuredClone(action));
        const outcome = receipt.outcome;
if($mismatch)
            throw new Error("unmatched routing receipt");
if($submitted)
            return { status: "pending", revision, evidence, decision };
const success=$success;
        await commit({ kind: "settle", revision, evidence, success });
        return { status: $reported, decision };
    }
    return {
        receive(input) {
            const signal = structuredClone(input);
            const result = $predecessor.then(() => processObservation(signal));
            tail = $completion.then($successReaction, $failureReaction);
            return result;
        },
    };
}
`),
	parse(read("../dist/matching/routing/actor.js")),
	holes,
);
const atoms = new Map(
	Object.entries({
		"Number.isSafeInteger(now)": "safe",
		now: "clock",
		lower: "lower",
		validUntil: "until",
		'decision.status !== "optimal"': "(not optimal)",
		"checked === undefined": "(not (valid safe1 observed first))",
		"current(checked) === undefined": "(not (valid safe2 first second))",
		"network.demands.some((d) => d.writer)": "writer",
		fleet: "fleet",
		'"writer" in fleet': "fencing",
		"network.demands.length !== 1": "(not single)",
		"admitFleetTransition(network, fleet)": "admitted",
		"receipt.revision !== revision": "(not matchesRevision)",
		"receipt.evidence !== evidence": "(not matchesEvidence)",
		outcome: "result",
		'"applied"': "1",
		'"refused"': "2",
		'"submitted"': "3",
	}),
);
const operators = new Map([
	["===", "="],
	["!==", "distinct"],
	["&&", "and"],
	["||", "or"],
	["<", "<"],
	["<=", "<="],
]);
function emit(node: ts.Node): string {
	const name = atoms.get(node.getText());
	if (name) return name;
	if (ts.isParenthesizedExpression(node)) return emit(node.expression);
	if (
		ts.isPrefixUnaryExpression(node) &&
		node.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${emit(node.operand)})`;
	ok(ts.isBinaryExpression(node), node.getText());
	const op = operators.get(node.operatorToken.getText());
	ok(op);
	return `(${op} ${emit(node.left)} ${emit(node.right)})`;
}
for (const [name, term] of Object.entries({
	"Number.isSafeInteger(revision)": "safeRevision",
	"Number.isSafeInteger(expires)": "safeExpiry",
	"pricing.at": "quoteTime",
	"network.now": "seenAt",
	"network.resources.length": "resources",
	"pricing.offers.length": "offers",
	"o.currency": "current",
	currency: "currency",
	revision: "revision",
	"1": "1",
}))
	atoms.set(name, term);
function observationField(name: string) {
	const key = `$${name}`;
	const node = holes.get(key);
	ok(node, key);
	holes.delete(key);
	return node;
}
for (const [name, term] of Object.entries({
	"!Object.is(this[key], value)": "changed",
	"Number.isNaN(value)": "nan",
	"value === Infinity": "positive",
	"value === -Infinity": "negative",
	"value === undefined": "(= tag 0)",
	"Array.isArray(this)": "slot",
	"Array.isArray(value)": "(= tag 6)",
	"Object.keys(value).length !== value.length": "(distinct keys size)",
	"isJsonObject(value)": "(or (= tag 5) (= tag 7))",
	"Object.getPrototypeOf(value) !== Object.prototype": "(= tag 7)",
}))
	atoms.set(name, term);
const jsonObject = parse(
	read("../../internal/economics/pricing/dist/json.js"),
).statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "isJsonObject",
);
const predicate = parse(
	"export function isJsonObject(value) { return (value !== undefined && value !== null && !Array.isArray(value) && Object(value) === value); }",
).statements[0];
ok(predicate && jsonObject);
bind(predicate, jsonObject, new Map());
const fieldsProof = read("EvidenceData.smt2").replace(
	/@(\w+)/g,
	(_, name: string) => emit(observationField(name)),
);
strictEqual(check(fieldsProof), `sat\nunsat${"\nsat".repeat(4)}`);
for (const [from, to] of [
	["(or changed nan)", "nan"],
	["(and (= tag 0) slot)", "false"],
	["(or changed nan)", "changed"],
	["positive) negative", "false) negative"],
	["positive) negative", "positive) false"],
	["(distinct keys size)", "false"],
	["(and (or (= tag 5) (= tag 7)) (= tag 7))", "false"],
	["(=> (= tag 6) (= gaps 0))", "true"],
	["(and prefixValid childValid)", "prefixValid"],
] as const)
	strictEqual(check(fieldsProof.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Evidence fields preserve finite JSON data and reject lossy serialization",
);
const treeProof = [
	fieldsProof
		.split("(check-sat)")[0]
		?.replace("(set-logic QF_LIA)", "(set-logic ALL)"),
	read("EvidenceTree.smt2"),
].join("\n");
strictEqual(check(treeProof), `sat\nunsat${"\nsat".repeat(5)}`);
for (const [original, replacement] of [
	["(or slot (distinct tag 0))", "true"],
	["(distinct tag 0)", "(> tag 1)"],
	["(store decoded key roundTrip)", "(store decoded probe roundTrip)"],
	["(store decoded key roundTrip)", "(store decoded key jsonNull)"],
	["(+ count (ite emitted 1 0))", "(+ count 1)"],
	["(and (>= tag 5) childValid)", "false"],
	["(and local (<= tag 4))", "false"],
	["(and (= tag 0) slot)", "false"],
	["(and prefixValid childValid)", "prefixValid"],
] as const)
	strictEqual(
		check(treeProof.replace(original, replacement)).split("\n")[1],
		"sat",
		original,
	);
console.log(
	"Evidence traversal preserves arbitrary fields and array positions with null distinct from omission",
);
const digits = observationField("digits").getText();
ok(/^\d$/.test(digits));
const scale = Number(digits);
const schema = read(
	"../../internal/economics/calculator/data-models/calculator.cue",
);
const maxFraction = schema.match(/^#Amount:.*\{1,(\d+)\}/m)?.[1];
ok(maxFraction);
const gatesTemplate = read("Observation.smt2").replace(
	/@(invalid|time|different|missing)\b/g,
	(_, key: string) => emit(observationField(key)),
);
export const observationContexts: string[] = [];
for (let places = 0; places <= Number(maxFraction); places++) {
	const align = Math.max(places, scale);
	const problem = gatesTemplate
		.replaceAll("@alignLeft", String(10n ** BigInt(align - places)))
		.replaceAll("@alignRight", String(10n ** BigInt(align - scale)))
		.replaceAll("@decimal", String(10n ** BigInt(places)));
	strictEqual(check(problem), "sat\nunsat\nsat\nsat\nsat");
	const prefix = problem.split("(check-sat)")[0];
	ok(prefix);
	const symbols = new Set(
		Array.from(
			prefix.matchAll(/\((?:declare-const|define-fun) (\w+)/g),
			(m) => m[1],
		),
	);
	observationContexts.push(
		prefix
			.replace("(set-logic QF_LIA)", "")
			.replace(/\b\w+\b/g, (k) => (symbols.has(k) ? `wire_${k}` : k)),
	);
	if (places === scale) {
		for (const [from, to] of [
			["(distinct quoteTime seenAt)", "false"],
			["(distinct current currency)", "false"],
			["(distinct resources offers)", "false"],
			["(< revision 1)", "false"],
			["(* micros 1)", "(* micros 10)"],
			["(or prefixMismatch", "(or false"],
		] as const)
			strictEqual(check(problem.replace(from, to)).split("\n")[1], "sat", from);
	}
}
console.log(
	"Observation guards preserve quote time, currency, cardinality and decimal budget",
);
const expression = holes.get("$expiry");
ok(expression);
holes.delete("$expiry");
atoms.set("r.observedAt", "time");
atoms.set("network.maxAge", "maxAge");
atoms.set("1", "1");
operators.set("+", "+");
const bound = emit(expression);
const shorten = `(define-fun shorten ((old Int)(time Int)) Int (ite (< old ${bound}) old ${bound}))`;
const stale = verifyCompiler().terms.get("stale");
ok(stale);
const invalid = `(define-fun invalid ((time Int)) Bool (let ((observed time)(now observed)(age maxAge)) ${stale}))`;
const dispatch = read("Dispatch.smt2").replace(
	/^\(define-fun shorten .*$/m,
	shorten,
);
const premise = dispatch.match(/^ (\(<= until cutoff\).*?)\)\)$/m)?.[1];
ok(premise);
const expiry = read("ResourceExpiry.smt2")
	.replace("; compiled", `${shorten}\n${invalid}`)
	.replace("@premise", premise);
strictEqual(check(expiry), "unsat\nsat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	[bound, "(+ time maxAge)"],
	[stale, "false"],
	["(or staleInput (invalid (stamp size)))", "(invalid (stamp size))"],
	["(ite (< next until) size witness)", "witness"],
] as const)
	strictEqual(check(expiry.replaceAll(from, to)).split("\n")[2], "sat", from);
console.log(
	"Compiled observation expiry and stale scan establish the dispatch premises",
);
const predecessor = observationField("predecessor").getText();
const completion = observationField("completion").getText();
ok(predecessor === "tail" || predecessor === "Promise.resolve()");
ok(completion === "result" || completion === "tail");
function recovers(field: string) {
	const handler = observationField(field);
	if (handler.getText() === "undefined")
		return field === "successReaction" ? "true" : "false";
	ok(
		ts.isArrowFunction(handler) &&
			handler.parameters.length === 0 &&
			handler.body.getText() === "undefined" &&
			!handler.modifiers,
	);
	return "true";
}
const queue = read("Queue.smt2")
	.replace("@predecessor", predecessor === "tail" ? "(- index 1)" : "0")
	.replace("@completion", completion === "result" ? "finished" : "received")
	.replace("@success", recovers("successReaction"))
	.replace("@failure", recovers("failureReaction"));
strictEqual(
	check(queue),
	"unsat\nsat\nunsat\nunsat\nsat\nsat\nsat\nsat\nunsat\nsat\nsat\nsat",
);
for (const [from, to] of [
	["(- waiting s)", "(- received s)"],
	["(- waiting f)", "0"],
	["(- waiting r)", "0"],
	["(or begin finish release)", "(or begin finish)"],
	["(ite rejected true true)", "(ite rejected false true)"],
	["(- index 1)", "index"],
] as const)
	strictEqual(check(queue.replace(from, to)).split("\n")[8], "sat", from);
const queuePrefix = queue.split("(push)(assert (and begin rejected")[0];
ok(queuePrefix);
for (const witness of [
	"(and (> newSignals 9007199254740991) begin rejected (startAt extended))",
	"(and (> newSignals 0) release rejected (releaseAt extended))",
	"(and (> index received) (startAt extended) (> newSignals 1))",
	"(and finish (> newSignals 0) (= index (+ received 1)) (not (startAt extended)))",
])
	strictEqual(
		check(`${queuePrefix}(assert ${witness})(check-sat)`),
		"unsat\nsat\nunsat\nunsat\nsat",
		witness,
	);
for (const [from, to] of [
	["(- index 1)", "0"],
	["(+ received newSignals)", "received"],
	["(<= index n)", "(= index n)"],
	["(startAt extended)", "false"],
	["(releaseAt extended)", "false"],
	["(= index (+ received 1))", "(<= index extended)"],
	["(< released finished)", "(< released received)"],
	["(ite rejected true true)", "(ite rejected false true)"],
	["(ite rejected true true)", "(ite rejected true false)"],
] as const)
	strictEqual(check(queue.replace(from, to)).split("\n")[2], "sat", from);
console.log(
	"Sequential admission, rejection recovery and decreasing work to each queued position proved",
);
const fields = observationField("payload");
ok(ts.isObjectLiteralExpression(fields));
const projection = new Map<string, string>();
const terms = new Map(
	Object.entries({
		fleetId: "fleetId",
		revision: "revisionNumber",
		validUntil: "validUntil",
		currency: "currencyId",
		network: "quoted",
		plan: "winner",
		fleet: "fleet",
	}),
);
for (const field of fields.properties) {
	ok(ts.isShorthandPropertyAssignment(field) || ts.isPropertyAssignment(field));
	const key = field.name.getText();
	ok(!projection.has(key));
	const expression = ts.isShorthandPropertyAssignment(field)
		? key
		: field.initializer.getText();
	const term = terms.get(expression);
	ok(term, expression);
	projection.set(key, term);
}
const present = observationField("hasFleet").getText();
ok(present === "fleet" || present === "!fleet");
projection.set("present", present === "fleet" ? "supplied" : "(not supplied)");
const authorization = terms.get(observationField("authorization").getText());
ok(authorization);
ok(!projection.has("fleet"));
projection.set("fleet", authorization);
strictEqual(projection.size, 8);
function checkProjection(fault?: string) {
	return check(
		read("ActionEvidence.smt2").replace(/@(\w+)/g, (_, key: string) => {
			const term = projection.get(key);
			ok(term, key);
			if (fault === key) return key === "present" ? "false" : "0";
			return term;
		}),
	);
}
strictEqual(checkProjection(), "sat\nunsat\nsat\nsat\nsat");
for (const field of projection.keys())
	strictEqual(checkProjection(field).split("\n")[1], "sat", field);
console.log(
	"Reservation binds the emitted route action including fleet and quoted network",
);

const reported = observationField("reported").getText();
ok(reported === "outcome" || reported === "receipt.outcome");
const definitions = [...holes].map(([id, node]) => {
	const args = id === "$valid" ? "((safe Bool)(lower Int)(clock Int))" : "()";
	return `(define-fun ${id === "$writer" ? "writerBlock" : id.slice(1)} ${args} Bool ${emit(node)})`;
});
function check(script: string) {
	return execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:60"], {
		input: script,
		encoding: "utf8",
	}).trim();
}
const mailbox = read("Mailbox.smt2")
	.replace("@reported", reported === "outcome" ? "result" : "laterOutcome")
	.replace("; guards", definitions.join("\n"));
strictEqual(check(mailbox), "sat\nunsat");
strictEqual(
	check(mailbox.replace("(and (not held) encodable)", "(not held)")),
	"sat\nsat",
);
strictEqual(
	check(
		mailbox.replace(
			"reportedOutcome () Int result",
			"reportedOutcome () Int laterOutcome",
		),
	),
	"sat\nsat",
);
for (const guard of definitions) {
	strictEqual(
		check(mailbox.replace(guard, guard.replace(/\) Bool .*$/, ") Bool true)"))),
		"sat\nsat",
		guard,
	);
}
for (const [from, to] of [
	["(distinct result 3)", "(distinct result 1)"],
	["(distinct result 3)", "false"],
	["(not matchesEvidence)", "false"],
	["(not matchesRevision)", "false"],
] as const) {
	ok(mailbox.includes(from));
	strictEqual(check(mailbox.replace(from, to)), "sat\nsat", from);
}
const journal = read("Journal.smt2");
const boundary = journal.lastIndexOf("(assert (not (and");
ok(boundary > 0);
const cardinality =
	journal.slice(0, boundary) + read("JournalCardinality.smt2");
strictEqual(check(cardinality), "unsat\nsat\nunsat\nunsat\nunsat\nsat\nsat");
for (const [from, to, index] of [
	["(store issued incoming true)", "(store issued revision true)", 3],
	["(store settled incoming true)", "settled", 3],
	["(<= incoming n)", "(< incoming n)", 3],
	["(>= end incoming)", "true", 4],
] as const)
	strictEqual(
		check(cardinality.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
strictEqual(check(journal), "unsat\nsat\nunsat");
for (const guard of [
	"(not pending)",
	"(> incoming revision)",
	"(>= stamp observed)",
	"(= incoming revision)",
]) {
	strictEqual(check(journal.replace(guard, "true")), "unsat\nsat\nsat", guard);
}
console.log(
	"Actor admission, dispatch, receipt and unbounded journal safety obligations passed",
);

const gates = mailbox.split("(check-sat)")[0];
ok(gates);
ok(gates.includes("(define-fun dispatch"));
for (const claim of [
	"(and (not mismatch) submitted (not committed) (distinct result laterOutcome))",
	"(and (= result 3) (not matchesRevision) matchesEvidence mismatch)",
	"(and (= result 3) matchesRevision (not matchesEvidence) mismatch)",
	"(and (= result 4) matchesRevision matchesEvidence mismatch)",
	"(and confirmed success (not committed))",
	"(and confirmed (not success) (not committed))",
])
	strictEqual(
		check(`${gates}(assert (and dispatch returned ${claim}))(check-sat)`),
		"sat",
		claim,
	);
const combined = [
	verifyFrontier(),
	gates.replace("(set-logic ALL)", "").replaceAll(/\bvalid\b/g, "clockValid"),
	dispatch,
].join("\n");
const sections = combined.split("(define-fun safeIssue");
strictEqual(sections.length, 2);
const [premises] = sections;
ok(premises);
export const dispatchContext = premises.replaceAll("(check-sat)", "");
strictEqual(check(combined), "unsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= answer successCode)", "found"],
	["(<= until cutoff)", "true"],
	["(and (not staleInput) (= answer successCode))", "(= answer successCode)"],
	["(le f rival) (<= (value chosen) (value f))", "true"],
] as const) {
	strictEqual(check(combined.replace(from, to)).split("\n")[1], "sat", from);
}
console.log(
	"Solver and actor composition excludes suboptimal, stale and incomplete dispatch",
);
const journalTrace = [
	gates,
	read("JournalPort.smt2"),
	read("JournalDispatch.smt2"),
].join("\n");
strictEqual(check(journalTrace), `sat\nunsat${"\nsat".repeat(6)}`);
for (const [from, to] of [
	["(and observe issue) 2 1", "false 2 1"],
	["(> r (rev s))", "(>= r (rev s))"],
	["(>= t (stamp s))", "true"],
	["(distinct (phase s) 2)", "true"],
	["(and wrote acknowledgeFirst)", "acknowledgeFirst"],
	["(and released acknowledgeLast)", "acknowledgeLast"],
	["(and finish deliverLast)", "finish"],
	["(and (not expired) success)", "success"],
	["(ite (ite observe issue ok) e 0)", "0"],
	[
		"(advance stored false false revision observed evidence",
		"(advance stored false false revision observed 0",
	],
] as const)
	strictEqual(
		check(journalTrace.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
const issueStep = journalTrace.slice(0, journalTrace.indexOf("(check-sat)"));
ok(issueStep.includes("(define-fun issued"));
const race =
	issueStep.replace(
		"(assert (= committed (and released acknowledgeLast)))",
		"",
	) + read("JournalRaces.smt2");
strictEqual(check(race), "sat\nunsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(= e (token s))", "true"],
	["(= r (rev s))", "true"],
	["(distinct (phase s) 2)", "true"],
	["(> r (rev s))", "(>= r (rev s))"],
	["(ite wins verdict firstResult)", "verdict"],
	["(or consumed wins)", "wins"],
	["(advance competing false", "(advance stored false"],
	["(ite outcome 3 1)", "3"],
	["(and actorWon acknowledgeLast)", "(and released acknowledgeLast)"],
] as const)
	strictEqual(check(race.replace(from, to)).split("\n")[1], "sat", from);
const once = issueStep + read("JournalOnce.smt2");
strictEqual(check(once), "unsat\nsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(> r (rev s))", "(>= r (rev s))"],
	["(= r (rev s))", "true"],
	["(and wrote acknowledgeFirst)", "acknowledgeFirst"],
	["(and wrote reserve)", "false"],
	["(counted dispatch)", "(* 2 (counted dispatch))"],
	["(>= (rev s) tracked)", "true"],
	["(ite (ite observe issue ok) e 0)", "0"],
] as const)
	strictEqual(check(once.replace(from, to)).split("\n")[2], "sat", from);
console.log(
	"At most one actor dispatch per scoped revision across retries, lost acknowledgements and settlement races",
);
const timeCheck = holes.get("$valid");
ok(timeCheck);
const resumedClock = emit(timeCheck);
const delayed =
	dispatchContext.replaceAll(/\bprior\b/g, "solverPrior") +
	read("JournalPort.smt2") +
	read("JournalDispatch.smt2").split("(check-sat)")[0] +
	read("JournalDelay.smt2").replace(
		"@clock",
		resumedClock.replaceAll(/\buntil\b/g, "savedUntil"),
	);
strictEqual(check(delayed), "unsat\nsat\nunsat\nsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(> r (rev s))", "(>= r (rev s))"],
	["(and wrote acknowledgeFirst)", "acknowledgeFirst"],
	["(and waiting release)", "release"],
	["(and resume (delayedValid validNow savedFirst now))", "resume"],
	["(ite schedule evidence savedEvidence)", "savedEvidence"],
	["(ite schedule until savedUntil)", "savedUntil"],
	["(and waiting (not resume))", "waiting"],
	["(+ calls (count invoke))", "(+ calls (* 2 (count invoke)))"],
	["(>= (rev s) tracked)", "true"],
	["(and (not staleInput) (= answer successCode))", "(= answer successCode)"],
	["(= answer successCode)", "found"],
] as const)
	strictEqual(check(delayed.replace(from, to)).split("\n")[2], "sat", from);
console.log(
	"A delayed dispatch consumes one acknowledged reservation across arbitrary intervening journal writes",
);

const savedContext = delayed.split("(push)(assert (not (invariant (row")[0];
ok(
	savedContext?.includes("(define-fun liveCall") &&
		!savedContext.includes("(check-sat)"),
);
const snapshot = savedContext + read("JournalSnapshot.smt2");
strictEqual(check(snapshot), "sat\nunsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(ite schedule capture saved)", "capture"],
	["(snapshot evidence", "(snapshot revision"],
	[
		"(value chosen) (value rival) (feasible rank exact)",
		"(value rival) (value chosen) (feasible rank exact)",
	],
	["(le f rival) (<= (value chosen) (value f))", "true"],
	["(= answer successCode)", "found"],
	["(<= until cutoff)", "true"],
	["(and resume (delayedValid validNow savedFirst now))", "resume"],
	[
		"first until probeTime maxAge expires",
		"first until probeTime maxAge first",
	],
] as const)
	strictEqual(check(snapshot.replace(from, to)).split("\n")[1], "sat", from);
console.log(
	"Resumed calls preserve the original optimum, evidence, writer approval and sample freshness across intervening journal changes",
);
const backend = parse(
	read("../../internal/economics/backend-routing/dist/network.js"),
);
const preflight = backend.statements.find(
	(n) => ts.isFunctionDeclaration(n) && n.name?.text === "single",
);
const pathPattern = parse(`function single(network){
 const n=parseNetwork(network);
 if(n.demands.length!==1)throw new RangeError("expected one service");
 for(const p of n.demands[0].paths)
 if($mismatch)throw new RangeError("path must end at its named backend");
 return n;
}`).statements[0];
ok(preflight && pathPattern);
const pathTerms = new Map<string, ts.Node>();
bind(pathPattern, preflight, pathTerms);
const condition = pathTerms.get("$mismatch");
ok(condition && ts.isBinaryExpression(condition));
strictEqual(condition.left.getText(), "p.hops.at(-1)");
strictEqual(condition.right.getText(), "p.id");
strictEqual(condition.operatorToken.getText(), "!==");
const checkFleet = holes.get("$veto");
ok(checkFleet);
strictEqual(emit(checkFleet), "(and fleet (or (not single) (not admitted)))");
const pathProof =
	gates +
	read("FleetPaths.smt2").replace(
		"@mismatch",
		"(distinct (select ends scanned) (select names scanned))",
	);
strictEqual(check(pathProof), "unsat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to, index] of [
	["(distinct (select ends scanned) (select names scanned))", "false", 0],
	["(< mismatchAt scanned) mismatched", "false mismatched", 0],
	["(not pathsNamed)", "pathsNamed", 1],
	["(not writerBlock)", "true", 1],
	["fleet single (not pathsNamed)", "fleet (not pathsNamed)", 1],
	[
		"(not pathFailure) (and (not held) encodable)",
		"(and (not held) encodable)",
		1,
	],
] as const)
	strictEqual(
		check(pathProof.replace(from, to)).split("\n")[index],
		"sat",
		from,
	);
console.log(
	"Every fleet path is checked before reservation and a mismatched backend rejects without writing",
);
const receiptProof = issueStep + read("ActorCompletion.smt2");
strictEqual(check(receiptProof), `unsat${"\nsat".repeat(14)}`);
for (const [from, to] of [
	["(ite accepted reason lostInitial)", "reason"],
	["(ite committed lapsed lostSettlement)", "lapsed"],
	["(ite reject (onHold subOptimal)", "(ite stale (onHold subOptimal)"],
	["(ite pathFailure invalidPath", "(ite pathFailure invalidEvidence"],
	["(ite (not returned) noReceipt", "(ite mismatch noReceipt"],
	["(ite submitted awaiting", "(ite success awaiting"],
	["(ite (= reportedOutcome 1) successAck refusalAck)", "successAck"],
	["(ite (not committed) lostSettlement", "(ite (not released) lostSettlement"],
	["(ite reserved 2 1)", "1"],
	["(ite finish 2 1)", "2"],
] as const)
	strictEqual(
		check(receiptProof.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"All fourteen mailbox completion classes agree with the issued and committed journal trace",
);
const faults = issueStep + read("ActorInterrupt.smt2");
strictEqual(check(faults), `unsat${"\nsat".repeat(7)}`);
for (const [from, to] of [
	["(and entered (not reject))", "entered"],
	["(not clockFault)", "true"],
	["(not malformed)", "true"],
	["(and reached reserved)", "reserved"],
	["(ite reached stored prior)", "stored"],
	[
		"(and secondRead clockTwo (not expired) copied)",
		"(and secondRead clockTwo (not expired))",
	],
	["(and secondRead clockTwo (or expired", "(and secondRead (or expired"],
	["(and copied returned", "(and returned"],
	["(and settleAttempt deliverLast)", "settleAttempt"],
	["(and (not expired) success)", "false"],
] as const)
	strictEqual(check(faults.replace(from, to)).split("\n")[0], "sat", from);
console.log(
	"Actor exceptions before reservation leave the journal untouched and later clock or clone faults retain the pending receipt",
);
const encodingPrefix = treeProof.split("(check-sat)")[0];
ok(encodingPrefix);
ok(
	encodingPrefix.includes("(define-fun nextMap") &&
		encodingPrefix.startsWith("(set-logic ALL)"),
);
const encodingTrace = [
	issueStep,
	encodingPrefix
		.replace("(set-logic ALL)", "")
		.replace(/\baccepted\b/g, "fieldAccepted"),
	read("JournalEncoding.smt2"),
].join("\n");
strictEqual(check(encodingTrace), `sat\nunsat${"\nsat".repeat(5)}`);
for (const [from, to] of [
	[
		"(and runtimeWritesJson siblingsValid fieldAccepted)",
		"(and siblingsValid fieldAccepted)",
	],
	[
		"(and runtimeWritesJson siblingsValid fieldAccepted)",
		"(and runtimeWritesJson fieldAccepted)",
	],
	[
		"(and runtimeWritesJson siblingsValid fieldAccepted)",
		"(and runtimeWritesJson siblingsValid)",
	],
	["(and (not held) encodable)", "(not held)"],
	["(store decoded key roundTrip)", "(store decoded probe roundTrip)"],
	["(or slot (distinct tag 0))", "true"],
	["(and wrote acknowledgeFirst)", "wrote"],
	["(and (or held reserve) deliverFirst)", "deliverFirst"],
] as const)
	strictEqual(
		check(encodingTrace.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Compiled evidence validation and encoding failure compose with journal reservation, lost acknowledgements and dispatch",
);
const capacityTrace =
	encodingTrace.split("(check-sat)")[0] + read("EncodingCapacity.smt2");
strictEqual(check(capacityTrace), "unsat" + "\nsat".repeat(4));
for (const [from, to] of [
	["(ite (and observe issue) 2 1)", "1"],
	["(ite (and observe issue) 2 1)", "2"],
	["(> r (rev s))", "(>= r (rev s))"],
	["(>= t (stamp s))", "(> t (stamp s))"],
	["(distinct (phase s) 2)", "true"],
	["(and (or held reserve) deliverFirst)", "(or held reserve)"],
	["(and wrote acknowledgeFirst)", "wrote"],
	["(and reserved (not expired))", "reserved"],
] as const) {
	ok(capacityTrace.includes(from), from);
	strictEqual(
		check(capacityTrace.replace(from, to)).split("\n")[0],
		"sat",
		from + " to " + to,
	);
}
console.log(
	"Encoded reservations need two journal slots and a current revision before acknowledgement can authorize dispatch",
);
const queueStep = queue.split("(push)")[0];
ok(queueStep);
ok(queueStep.includes("(define-fun canRelease"));
const actorHandoff = [
	issueStep,
	read("ActorCompletion.smt2").split("(push)")[0],
	read("ActorInterrupt.smt2").split("(push)")[0],
	queueStep
		.replace("(set-logic QF_LIA)", "")
		.replaceAll(/\breleased\b/g, "queueReleased")
		.replaceAll(/\bfinish\b/g, "queueFinish")
		.replaceAll(/\bstep\b/g, "queueStep"),
	read("ActorHandoff.smt2"),
].join("\n");
strictEqual(check(actorHandoff), "unsat" + "\nsat".repeat(6));
for (const [from, to] of [
	["(ite rejected true true)", "(ite rejected false true)"],
	["(distinct (phase s) 2)", "true"],
	["(> r (rev s))", "(>= r (rev s))"],
	["(>= t (stamp s))", "true"],
	["(and observe issue) 2 1", "false 2 1"],
	["(and reached (not blocked))", "reached"],
	["(and settleAttempt deliverLast)", "deliverLast"],
] as const)
	strictEqual(
		check(actorHandoff.replace(from, to)).split("\n")[0],
		"sat",
		from,
	);
console.log(
	"Both mailbox reactions release their successor while the durable journal preserves pending and completed evidence",
);
