import { ok, strictEqual, throws } from "node:assert/strict";
import ts from "typescript";
import type { PlacementComparison, PlacementTerms } from "../dist/index.js";
import { capture, program, theorem } from "./placement-binding.mts";
import { verifyPlacement } from "./verify-placement.mts";

const reject = capture(
	'function disqualifications(input, terms) {const missing = (input.requiredFeatures ?? []).filter((item) => !terms.features?.includes(item));return [$currency && "currency",$region && "region",$account && "account",$network && "private-network",$services && "service-count",$cpu && "per-service-cpu",$memory && "per-service-memory",$future && "future-quote",$expired && "expired-quote",...missing.map((item) => `feature:${item}`),].filter((r) => r !== false);}',
	program.statements.slice(4, 5),
);
const price = program.statements[5];
ok(price && ts.isFunctionDeclaration(price) && price.body);
const rate = capture(
	`const { choice, credit } = terms;
const paused = $paused, moving = $moving;
const missing = [];
function rate(name,price,volume){
 const quantity=amount(volume);
 if(!quantity.coefficient)return zero;
 if(price===undefined){missing.push(name);return zero;}
 return mul(amount(price),quantity);
}
const lines={
 hosting:rate("service-day",terms.serviceDay,String(input.services)),
 disk:rate("disk",terms.diskGibDay,$ordinary),
 backups:rate("backup",terms.backupGibDay,input.backupGib),
 network:rate("egress",terms.egressGib,$usage),
 builds:rate("build-minute",terms.buildMinute,$builds),
};
const daily=Object.values(lines).reduce(add,zero);
const transfer=rate("transfer",terms.transferGib,$transfer);
const overlap=rate("overlap",terms.overlap,$overlap);
const once=add(transfer,overlap);
if($asset)missing.push("credit-currency");
if($window)missing.push("credit-window");
if(missing.length)return {status:"unpriced",missing};`,
	price.body.statements.slice(0, 12),
);
const fields = {
	paused: "",
	moving: "",
	"terms.currency": "unit",
	"input.currency": "currency",
	"terms.region": "zone",
	"input.region": "region",
	"input.accounts?.includes(terms.account)": "account",
	"input.needsPrivateNetwork": "required",
	"terms.privateNetwork": "isolated",
	"terms.maxServices": "capacity",
	"input.services": "count",
	"terms.maxCpuMilli": "processors",
	"input.cpuMilliPerService": "cpu",
	"terms.maxMemoryMib": "ram",
	"input.memoryMibPerService": "memory",
	"terms.quotedDay": "quote",
	"terms.validUntilDay": "until",
	"input.startDay": "today",
	credit: "credit",
	"credit.asset": "asset",
	"credit.starts ?? 0": "start",
	"credit.expires": "expires",
	choice: "choice",
	'"pause"': "2",
	'"move"': "1",
	'"0"': "0",
	'"1"': "1",
};
function lift(n: ts.Node, volume?: string): string {
	const text = n.getText();
	if (text === volume) return "volume";
	if (Object.hasOwn(fields, text)) return fields[text as keyof typeof fields];
	if (ts.isParenthesizedExpression(n)) return lift(n.expression, volume);
	if (
		ts.isPrefixUnaryExpression(n) &&
		n.operator === ts.SyntaxKind.ExclamationToken
	)
		return `(not ${lift(n.operand, volume)})`;
	if (ts.isConditionalExpression(n))
		return `(ite ${lift(n.condition)} ${lift(n.whenTrue, volume)} ${lift(n.whenFalse, volume)})`;
	ok(ts.isBinaryExpression(n), text);
	const ops = {
		"!==": "distinct",
		"===": "=",
		"&&": "and",
		"<": "<",
		">": ">",
		"<=": "<=",
		">=": ">=",
	};
	const op = ops[n.operatorToken.getText() as keyof typeof ops];
	ok(op);
	return `(${op} ${lift(n.left)} ${lift(n.right)})`;
}
fields.paused = lift(rate("paused"));
fields.moving = lift(rate("moving"));
const bindings = {
	...Object.fromEntries(
		[
			"currency",
			"region",
			"account",
			"network",
			"services",
			"cpu",
			"memory",
			"future",
			"expired",
		].map((k) => [k, lift(reject(k))]),
	),
	asset: lift(rate("asset")),
	window: lift(rate("window")),
	ordinary: lift(rate("ordinary"), "input.retainedGib"),
	usage: lift(rate("usage"), "input.dailyEgressGib"),
	transfer: lift(rate("transfer"), "input.migrationGib"),
	overlap: lift(rate("overlap")),
};
strictEqual(lift(rate("builds"), "input.dailyBuildMinutes"), bindings.usage);
theorem("PlacementAdmission", bindings);
throws(() => theorem("PlacementAdmission", { ...bindings, usage: "volume" }), {
	code: "ERR_ASSERTION",
});
const incumbent: PlacementTerms = {
	id: "source",
	choice: "stay",
	region: "west",
	currency: "USD",
	payer: "owner",
	source: "catalog-v1",
	quotedDay: 100,
	validUntilDay: 105,
	account: "account",
	features: ["sql", "job"],
	privateNetwork: true,
	maxServices: 2,
	maxCpuMilli: 500,
	maxMemoryMib: 256,
	serviceDay: "1",
	diskGibDay: "0.01",
	backupGibDay: "0.1",
	egressGib: "0.1",
	buildMinute: "0.1",
};
const move: PlacementTerms = {
	...incumbent,
	id: "destination",
	choice: "move",
	serviceDay: "0.5",
	transferGib: "0.5",
	overlap: "2",
	credit: { asset: "USD", amount: "15", expires: 105 },
};
const request: PlacementComparison = {
	startDay: 100,
	workload: "web+worker",
	region: "west",
	currency: "USD",
	minorDigits: 2,
	accounts: ["account"],
	requiredFeatures: ["sql", "job"],
	needsPrivateNetwork: true,
	services: 2,
	cpuMilliPerService: 500,
	memoryMibPerService: 256,
	retainedGib: "10",
	backupGib: "2",
	dailyEgressGib: "3",
	dailyBuildMinutes: "4",
	migrationGib: "20",
	terms: [incumbent, move],
};

verifyPlacement(request);
verifyPlacement({ ...request, terms: [incumbent, incumbent] });
verifyPlacement({ ...request, terms: [move] });
verifyPlacement({
	...request,
	terms: [incumbent, { ...move, choice: "stay" }],
});
for (const choice of ["stay", "pause", "move"] as const) {
	const {
		serviceDay,
		diskGibDay,
		backupGibDay,
		buildMinute,
		egressGib,
		...unpriced
	} = incumbent;
	const t = {
		...unpriced,
		id: "candidate",
		choice,
		credit: { asset: "EUR", amount: "0", expires: 0 },
	};
	const terms: PlacementComparison["terms"] =
		choice === "stay" ? [t] : [incumbent, t];
	verifyPlacement({ ...request, terms });
	verifyPlacement({
		...request,
		terms,
		accounts: [],
		requiredFeatures: ["a", "a"],
		currency: "EUR",
		region: "east",
		startDay: 105,
	});
	verifyPlacement({
		...request,
		terms,
		retainedGib: "0.00",
		backupGib: "0",
		migrationGib: "0",
		dailyEgressGib: "0",
		dailyBuildMinutes: "0",
	});
}
capture(
	`import { parsePlacementComparison } from "./_generated/cue/data_models/parse.js";
import { addDecimal as add, compareDecimal as compare, decimalFromBigInt, formatDecimal as fmt, minDecimal, multiplyDecimal as mul, roundDecimalToMultiple, subtractDecimal as subtract, DECIMAL_ZERO as zero, } from "./decimal.js";
import { active } from "./funding.js";
import { amount } from "./rates.js";`,
	program.statements.slice(0, 4),
);
capture(
	`function assess(input,terms){
 const reasons=disqualifications(input,terms);
 const context={id:terms.id,choice:terms.choice,payer:terms.payer,source:terms.source,quotedDay:terms.quotedDay,account:terms.account,};
 if(reasons.length)return {...context,status:"excluded",reasons};
 return {...context,...price(input,terms)};
}`,
	program.statements.slice(6, 7),
);
strictEqual(price.name?.text, "price");
strictEqual(price.parameters.map((p) => p.getText()).join(","), "input,terms");
ok(!price.modifiers && !price.asteriskToken);
for (const minorDigits of [0, 1, 2, 3, 4]) {
	for (const starts of [0, 100, 101, 129, 130, 189, 190]) {
		const candidate = {
			...move,
			serviceDay: "0.000000000000000000000000000000000001",
			transferGib: "0.000025",
			credit: { asset: "USD", amount: "2.50001", starts, expires: starts + 29 },
		};
		verifyPlacement({
			...request,
			minorDigits,
			terms: [
				incumbent,
				candidate,
				{ ...candidate, id: "paused", choice: "pause" },
			],
		});
	}
}
verifyPlacement({
	...request,
	startDay: 4294967294,
	terms: [
		{
			...incumbent,
			validUntilDay: 4294967295,
			credit: { asset: "USD", amount: "99", expires: 4294967295 },
		},
	],
});
const tied = {
	...move,
	transferGib: "0",
	overlap: "0",
	serviceDay: "0.999999",
	credit: { asset: "USD", amount: "0", expires: 101 },
};
const { serviceDay: unused, ...incomplete } = incumbent;
for (const choice of ["pause", "move"] as const) {
	verifyPlacement({
		...request,
		terms: [tied, { ...incomplete, id: "unknown", choice }, incumbent],
	});
}
verifyPlacement({
	...request,
	terms: [
		tied,
		incumbent,
		{
			...move,
			id: "reversal",
			serviceDay: "2",
			credit: { asset: "USD", amount: "99", expires: 120 },
		},
	],
});

const metered = {
	kind: "metered",
	source: "quote",
	currency: "USD",
	quotedDay: 100,
	validUntilDay: 101,
	tokensPerDay: "1500000",
	pricePerToken: "0.000000375",
} as const;
for (const model of [
	{ kind: "local" },
	{ kind: "user-managed-subscription" },
	{ kind: "metered" },
	{ ...metered, currency: "EUR" },
	{ ...metered, quotedDay: 101 },
	{ ...metered, quotedDay: 99, validUntilDay: 100 },
	{
		kind: "metered",
		source: "quote",
		currency: "USD",
		quotedDay: 100,
		validUntilDay: 101,
		pricePerToken: "1",
	},
	{ ...metered, tokensPerDay: "0" },
	metered,
] as const)
	verifyPlacement({ ...request, model, maxFirstMonthCost: "100" });
const twin: PlacementTerms = {
	...incumbent,
	id: "aaa",
	choice: "move",
	transferGib: "0",
	overlap: "0",
};
const { serviceDay: omitted, ...unpriced } = twin;
ok(omitted);
for (const maxFirstMonthCost of [
	"0",
	"86.99",
	"87",
	"89.99",
	"90",
	"90.01",
	"1000",
]) {
	verifyPlacement({ ...request, maxFirstMonthCost, terms: [incumbent, twin] });
	verifyPlacement({
		...request,
		maxFirstMonthCost,
		terms: [incumbent, unpriced],
	});
	verifyPlacement({
		...request,
		maxFirstMonthCost,
		terms: [incumbent, { ...unpriced, choice: "pause" }],
	});
	verifyPlacement({
		...request,
		maxFirstMonthCost,
		terms: [{ ...incumbent, maxServices: 1 }],
	});
}
