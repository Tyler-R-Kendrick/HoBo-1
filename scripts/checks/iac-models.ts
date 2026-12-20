import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../lib/model-check.mts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const pricingDir = join(root, "packages/internal/economics/pricing/model");
const brokerDir = join(root, "packages/internal/economics/broker/model");
const controlPlaneDir = join(
	root,
	"packages/internal/core/control-plane/model",
);
const dispatcherDir = join(
	root,
	"packages/internal/economics/dispatcher/model",
);
const alchemyDir = join(root, "packages/internal/providers/iac/alchemy/model");
const scratch = mkdtempSync(join(tmpdir(), "hobo-iac-models-"));

type Replacement = readonly [before: string, after: string];
type CheckCase = {
	readonly label: string;
	readonly reps?: readonly Replacement[];
	readonly config?: string;
	readonly invariant?: string;
	readonly targetError?: string;
	readonly failError?: string;
	readonly log?: string;
};

function check(name: string, directory: string, stateDirectory: string) {
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			stateDirectory,
			"-config",
			`${name}.cfg`,
			`${name}.tla`,
		],
		directory,
	);
	assertModelCheckExited(result);
	return result;
}

function applyReplacements(
	source: string,
	reps: readonly Replacement[],
	errMsg: string,
): string {
	let out = source;
	for (const [before, after] of reps) {
		if (source.split(before).length !== 2) throw new Error(errMsg);
		out = out.replace(before, after);
	}
	return out;
}

function runBaseline(
	name: string,
	dir: string,
	options?: {
		readonly requireNoError?: boolean;
		readonly printStdout?: boolean;
		readonly printStderr?: boolean;
		readonly tag?: string;
	},
) {
	const result = check(name, dir, join(scratch, options?.tag ?? name));
	if (options?.printStdout ?? true) process.stdout.write(result.stdout);
	if (options?.printStderr ?? false) process.stderr.write(result.stderr);
	if (
		result.status !== 0 ||
		(options?.requireNoError &&
			!result.stdout.includes("No error has been found"))
	)
		throw new Error(
			`${name} model checking failed:\n${result.stdout}\n${result.stderr}`,
		);
}

function runCase(
	name: string,
	source: string,
	baseConfig: string,
	c: CheckCase,
	slug: string,
) {
	const mutated = c.reps
		? applyReplacements(
				source,
				c.reps,
				c.targetError ?? `${name} ${c.label} mutation target changed`,
			)
		: source;
	const isolated = join(scratch, slug);
	mkdirSync(isolated);
	writeFileSync(join(isolated, `${name}.tla`), mutated);
	writeFileSync(join(isolated, `${name}.cfg`), c.config ?? baseConfig);
	const result = check(name, isolated, join(isolated, "states"));
	const matched = c.invariant
		? result.stdout.includes(`Invariant ${c.invariant} is violated`)
		: /Invariant .+ is violated/u.test(result.stdout);
	if (result.status === 0 || !matched)
		throw new Error(
			c.failError ??
				`${name} ${c.label} did not violate ${c.invariant ?? "an invariant"}`,
		);
	process.stdout.write(
		c.log ??
			`${name} ${c.label}: ${c.invariant ? `${c.invariant} ` : ""}counterexample found\n`,
	);
}

function load(dir: string, name: string) {
	return {
		source: readFileSync(join(dir, `${name}.tla`), "utf8"),
		config: readFileSync(join(dir, `${name}.cfg`), "utf8"),
	};
}

function runModelSuite(
	name: string,
	dir: string,
	cases: readonly CheckCase[],
	options?: {
		readonly requireNoError?: boolean;
		readonly printStdout?: boolean;
		readonly printStderr?: boolean;
		readonly cfg?: string;
	},
) {
	const { source, config } = load(dir, name);
	runBaseline(name, dir, options);
	for (const [i, c] of cases.entries())
		runCase(
			name,
			source,
			options?.cfg ?? config,
			c,
			`${name}-${i}-${c.label.replace(/[^a-z0-9-]+/giu, "-")}`,
		);
}

const cfgOf = (body: string, invariant: string) =>
	`SPECIFICATION Spec\n${body}CHECK_DEADLOCK FALSE\nINVARIANT TypeOK\nINVARIANT ${invariant}\n`;

try {
	runModelSuite("IacFinancialExpectation", brokerDir, [
		{
			label: "mutation 1",
			reps: [
				[
					"capturedKind = currentMode /\\ capturedId = currentId",
					"capturedId = currentId",
				],
			],
		},
		{
			label: "mutation 2",
			reps: [
				[
					"capturedKind = currentMode /\\ capturedId = currentId",
					"capturedKind = currentMode",
				],
			],
		},
		{
			label: "mutation 3",
			reps: [
				[
					'currentMode = "unpriced" /\\ allowUnpriced',
					'currentMode = "unpriced"',
				],
			],
		},
		{
			label: "implicit kind",
			reps: [
				[
					'IF submittedKind \\in {"priced", "unpriced"}',
					'IF submittedKind \\in {"priced", "unpriced", "missing"}',
				],
				[
					"capturedKind' = submittedKind",
					'capturedKind\' = (IF submittedKind = "missing" THEN "priced" ELSE submittedKind)',
				],
			],
			invariant: "ExplicitMode",
		},
	]);

	runModelSuite(
		"IacTransitions",
		controlPlaneDir,
		[
			{
				label: "mutation 1",
				reps: [
					[
						"StartApply(c) ==\n  /\\ snapshot[c] = version /\\ version < MaxVersion",
						"StartApply(c) ==\n  /\\ version < MaxVersion",
					],
				],
			},
			{
				label: "mutation 2",
				reps: [
					[
						'/\\ apply = "uncertain" /\\ fenced /\\ verified /\\ live = "none"\n  /\\ result',
						'/\\ apply = "uncertain"\n  /\\ result',
					],
				],
			},
		],
		{ printStderr: true },
	);

	const routeCfg = load(dispatcherDir, "IacRouting").config;
	const unpricedSel =
		'target = "unpriced" /\\ routeKind = "explicit" /\\ allowUnpriced';
	runModelSuite(
		"IacRouting",
		dispatcherDir,
		[
			{
				label: "mutation",
				reps: [
					[
						'/\\ phase = "uncertain" /\\ candidate \\in fenced /\\ candidate \\notin live\n  /\\ verified\' = TRUE',
						'/\\ phase = "uncertain"\n  /\\ verified\' = TRUE',
					],
				],
			},
			{
				label: "zero-price mutation",
				reps: [["IF candidate \\in PricedTargets", 'IF candidate = "priced"']],
				invariant: "ZeroPriceUsesBudget",
			},
			{
				label: "zero-price witness",
				config: `${routeCfg}\nINVARIANT ZeroPriceReservationNotReached\n`,
				invariant: "ZeroPriceReservationNotReached",
				failError: "IacRouting zero-price reservation was not reached",
				log: "IacRouting zero-price witness: reservation reached\n",
			},
			{
				label: "unpriced-policy mutation",
				reps: [[unpricedSel, 'target = "unpriced" /\\ routeKind = "explicit"']],
				invariant: "UnpricedRequiresPolicy",
			},
			{
				label: "incomplete-model mutation",
				reps: [[unpricedSel, 'routeKind = "explicit" /\\ allowUnpriced']],
				invariant: "IncompleteNeverSelected",
			},
			{
				label: "unpriced witness",
				config: `${routeCfg}\nINVARIANT UnpricedReservationNotReached\n`,
				invariant: "UnpricedReservationNotReached",
				failError: "IacRouting authorized unpriced reservation was not reached",
				log: "IacRouting unpriced witness: reservation reached\n",
			},
		],
		{ printStderr: true },
	);

	for (const name of [
		"IacAgreementStatus",
		"IacSharedFixedQuantity",
		"IacPricingScope",
		"IacDestroyPricing",
		"IacFixedPricing",
	])
		runBaseline(name, pricingDir, { printStderr: true });

	const zeroCfg = load(brokerDir, "IacZeroLiability").config;
	const zeroGuard = '/\\ status[o] = "idle" /\\ Bounded = {}';
	runModelSuite(
		"IacZeroLiability",
		brokerDir,
		[
			{
				label: "zero-hold-witness",
				config: `${zeroCfg}\nINVARIANT NoZeroHold\n`,
				invariant: "NoZeroHold",
			},
			{
				label: "multiple-unbounded-witness",
				config: `${zeroCfg}\nINVARIANT NoTwoUnbounded\n`,
				invariant: "NoTwoUnbounded",
			},
			{
				label: "zero-hold-mutation",
				reps: [[zeroGuard, '/\\ status[o] = "idle" /\\ HeldLiability = 0']],
				invariant: "ExclusiveExposure",
			},
		],
		{ printStderr: true },
	);

	const { source: budgetSource, config: budgetCfg } = load(
		brokerDir,
		"IacBudget",
	);
	if (budgetCfg.split("CONSTANT Limit = 2").length !== 2)
		throw new Error("IacBudget limit configuration changed");
	const budgetGuard = "/\\ spent + Cardinality(ActivePriced) + 1 <= Limit";
	runModelSuite(
		"IacBudget",
		brokerDir,
		[
			{
				label: "mutation 1",
				reps: [
					[
						"/\\ guard \\in BOOLEAN /\\ (settlementTrust \\/ guard)",
						"/\\ guard \\in BOOLEAN",
					],
				],
			},
			{
				label: "mutation 2",
				reps: [
					[
						'/\\ mode[o] # "priced" \\/ settlementTrust \\/ guarded[o]',
						"/\\ TRUE",
					],
				],
			},
			{
				label: "mutation 3",
				reps: [
					[
						'/\\ status[o] = "idle" /\\ ActiveUnpriced = {}',
						'/\\ status[o] = "idle"',
					],
				],
			},
			{
				label: "mutation 4",
				reps: [
					[
						"/\\ fenced[o] /\\ verified[o] /\\ ~live[o] /\\ actual \\in 0..3",
						"/\\ actual \\in 0..3",
					],
				],
			},
			{
				label: "missing-reserve-limit",
				reps: [[budgetGuard, "/\\ TRUE"]],
				config: cfgOf("CONSTANT Limit = 2\n", "PricedReservationWithinBudget"),
				invariant: "PricedReservationWithinBudget",
			},
			{
				label: "missing-outstanding-holds",
				reps: [[budgetGuard, "/\\ spent + 1 <= Limit"]],
				config: cfgOf("CONSTANT Limit = 1\n", "PricedReservationWithinBudget"),
				invariant: "PricedReservationWithinBudget",
			},
			{
				label: "missing-settled-spend",
				reps: [[budgetGuard, "/\\ Cardinality(ActivePriced) + 1 <= Limit"]],
				config: cfgOf("CONSTANT Limit = 2\n", "PricedReservationWithinBudget"),
				invariant: "PricedReservationWithinBudget",
			},
			{
				label: "two-concurrent-priced-holds",
				config: cfgOf("CONSTANT Limit = 2\n", "AtMostOnePricedHold"),
				invariant: "AtMostOnePricedHold",
			},
			{
				label: "two-concurrent-unpriced-holds",
				config: cfgOf("CONSTANT Limit = 2\n", "AtMostOneUnpricedHold"),
				invariant: "AtMostOneUnpricedHold",
			},
			{
				label: "actual-cost-overrun",
				config: cfgOf("CONSTANT Limit = 2\n", "PricedActualNeverExceedsBudget"),
				invariant: "PricedActualNeverExceedsBudget",
			},
		],
		{ printStderr: true },
	);
	const narrowDir = join(scratch, "budget-limit-one");
	mkdirSync(narrowDir);
	writeFileSync(join(narrowDir, "IacBudget.tla"), budgetSource);
	writeFileSync(
		join(narrowDir, "IacBudget.cfg"),
		`${budgetCfg.replace("CONSTANT Limit = 2", "CONSTANT Limit = 1")}\nINVARIANT AtMostOnePricedHold\n`,
	);
	const narrowResult = check("IacBudget", narrowDir, join(narrowDir, "states"));
	process.stdout.write(narrowResult.stdout);
	process.stderr.write(narrowResult.stderr);
	if (narrowResult.status !== 0)
		throw new Error("IacBudget limit-one model checking failed");

	const pricingMutations: readonly (readonly [string, string, string])[] = [
		["IacAgreementStatus", "IF NeedsRejection", "IF FALSE"],
		[
			"IacSharedFixedQuantity",
			"Eligible == targetKnown /\\ otherKnown /\\ selectorKnown",
			"Eligible == targetKnown /\\ selectorKnown",
		],
		[
			"IacSharedFixedQuantity",
			"Eligible == targetKnown /\\ otherKnown /\\ selectorKnown",
			"Eligible == targetKnown /\\ otherKnown",
		],
		[
			"IacSharedFixedQuantity",
			"BaselineAmount == otherCost",
			'BaselineAmount == IF status = "past-due" THEN 0 ELSE otherCost',
		],
		[
			"IacDestroyPricing",
			'model == IF operation = "destroy" THEN destroyModel ELSE deployModel',
			'model == IF operation = "destroy" /\\ destroyModel # "none" THEN destroyModel ELSE deployModel',
		],
		[
			"IacDestroyPricing",
			'ELSE IF operation = "destroy" /\\ model # "destroy" THEN "unsupported"',
			'ELSE IF FALSE THEN "unsupported"',
		],
		[
			"IacDestroyPricing",
			'ELSE IF model = "destroy" /\\ declaration = "missing" THEN "incomplete"',
			'ELSE IF FALSE THEN "incomplete"',
		],
		[
			"IacDestroyPricing",
			'ELSE IF model = "destroy" /\\\n          (declaration = "cancels" \\/ workload = "remove" \\/ sourceRefs)',
			"ELSE IF FALSE",
		],
		[
			"IacDestroyPricing",
			'ELSE IF model = "source-action" THEN "unsupported"',
			'ELSE IF FALSE THEN "unsupported"',
		],
		[
			"IacDestroyPricing",
			'ELSE IF workload = "remove" THEN "unsupported"',
			'ELSE IF FALSE THEN "unsupported"',
		],
		[
			"IacDestroyPricing",
			'ELSE IF sourceRefs THEN "unsupported"',
			'ELSE IF FALSE THEN "unsupported"',
		],
		[
			"IacDestroyPricing",
			'/\\ assessment = "unavailable" /\\ route = "pending"',
			'/\\ assessment # "pending" /\\ route = "pending"',
		],
		[
			"IacDestroyPricing",
			'/\\ route\' = IF budgetAllows THEN "priced-held" ELSE "denied"',
			'/\\ route\' = "priced-held"',
		],
		[
			"IacPricingScope",
			"IF present /\\ ScopeMatches",
			"IF ~present \\/ ScopeMatches",
		],
		["IacFixedPricing", "/\\ usagePriced \\/ fixedApplicable", "/\\ TRUE"],
		[
			"IacFixedPricing",
			"/\\ ~fixedApplicable \\/ ~requiresQuantity \\/ (agreementQuantity /\\ workloadQuantity)",
			"/\\ TRUE",
		],
		["IacFixedPricing", 'ELSE "unavailable"', 'ELSE "zero"'],
	];
	for (const [i, [name, before, after]] of pricingMutations.entries()) {
		const { source, config } = load(pricingDir, name);
		runCase(
			name,
			source,
			config,
			{ label: `mutation ${i + 1}`, reps: [[before, after]] },
			`pricing-mutation-${i}`,
		);
	}
	for (const [name, invariant] of [
		["IacAgreementStatus", "AgreementNoUnavailable"],
		["IacAgreementStatus", "AgreementNoContinuation"],
		["IacAgreementStatus", "NoUnknownStatusRejection"],
		["IacAgreementStatus", "NoUnreferencedTrialRejection"],
		["IacSharedFixedQuantity", "NoMissingQuantity"],
		["IacSharedFixedQuantity", "NoUnknownSelector"],
		["IacSharedFixedQuantity", "NoExplicitZeroQuote"],
		["IacSharedFixedQuantity", "NoPastDueQuote"],
		["IacDestroyPricing", "NoPricedHold"],
		["IacDestroyPricing", "NoUnpricedHold"],
		["IacDestroyPricing", "NoDeployWithUnpricedDestroy"],
		["IacFixedPricing", "NoFixedZero"],
		["IacFixedPricing", "NoFixedPositive"],
		["IacFixedPricing", "NoUnavailable"],
	] as const) {
		const { source, config } = load(pricingDir, name);
		runCase(
			name,
			source,
			config,
			{
				label: invariant,
				config: `${config}\nINVARIANT ${invariant}\n`,
				invariant,
				failError: `${invariant} witness was not reached`,
				log: `${invariant}: witness found\n`,
			},
			invariant,
		);
	}

	const receiptCfg = load(brokerDir, "IacPricedReceipt").config;
	runModelSuite(
		"IacPricedReceipt",
		brokerDir,
		[
			{
				label: "mutation 1",
				reps: [
					[
						'IF reserveMatches THEN "await-claim" ELSE "uncertain-reserve"',
						'IF TRUE THEN "await-claim" ELSE "uncertain-reserve"',
					],
				],
			},
			{
				label: "mutation 2",
				reps: [
					[
						'IF claimMatches THEN "await-check" ELSE "uncertain-claim"',
						'IF TRUE THEN "await-check" ELSE "uncertain-claim"',
					],
				],
			},
			{
				label: "mutation 3",
				reps: [
					[
						'IF stillHeld THEN "admitted" ELSE "uncertain-revalidation"',
						'IF TRUE THEN "admitted" ELSE "uncertain-revalidation"',
					],
				],
			},
			...(
				[
					"NoAdmission",
					"NoReserveUncertainty",
					"NoClaimUncertainty",
					"NoRevalidationUncertainty",
				] as const
			).map((invariant) => ({
				label: invariant,
				config: `${receiptCfg}\nINVARIANT ${invariant}\n`,
				invariant,
				failError: `${invariant} witness was not reached`,
				log: `${invariant}: witness found\n`,
			})),
		],
		{ printStderr: true },
	);

	const { source: grantSource, config: grantCfg } = load(
		alchemyDir,
		"IacGrant",
	);
	const grantWitness = (epochs: number, slots: number, invariant: string) =>
		cfgOf(
			`CONSTANTS MaxEpochs = ${epochs}\n          RequestSlots = ${slots}\n`,
			invariant,
		);
	const allReqs =
		"/\\ \\A r \\in Requests : requestGeneration[r] # Len(history) \\/\n       ~ledgerPending[r] \\/ Len(history) \\in permanentlyFenced";
	const epochRep: Replacement = [
		'/\\ phase[e] = "unused"',
		'/\\ phase[e] \\in {"unused", "retired"}',
	];
	const routeRep: Replacement = ["/\\ ~routeOpen[current]", "/\\ TRUE"];
	runModelSuite(
		"IacGrant",
		alchemyDir,
		[
			{
				label: "A-B-A-witness",
				config: grantWitness(3, 1, "AtoBtoAUnreachable"),
				invariant: "AtoBtoAUnreachable",
			},
			{
				label: "timed-out-provider-still-completes",
				config: grantWitness(3, 1, "NoTimeoutCompletionAfterRouteFence"),
				invariant: "NoTimeoutCompletionAfterRouteFence",
			},
			{ label: "fresh-epoch", reps: [epochRep], invariant: "FreshGrantEpochs" },
			{
				label: "route-fence",
				reps: [routeRep],
				invariant: "RetiredRoutesFenced",
			},
			{
				label: "drain",
				reps: [[allReqs, "/\\ TRUE"]],
				invariant: "NoRetiredOutstanding",
			},
			{
				label: "timeout",
				reps: [
					[
						"TimeoutPending(r) == ledgerPending",
						"TimeoutPending(r) == [ledgerPending EXCEPT ![r] = FALSE]",
					],
				],
				invariant: "NoRetiredOutstanding",
			},
			{
				label: "provider-fence",
				reps: [
					["/\\ requestGeneration[r] \\notin permanentlyFenced", "/\\ TRUE"],
				],
				invariant: "NoLateEffect",
			},
			{
				label: "ownership",
				reps: [
					[
						"MigrateOwnership ==\n  /\\ owner = 1\n  /\\ current = 0",
						"MigrateOwnership ==\n  /\\ owner = 1",
					],
				],
				invariant: "CurrentGrantOwnsResource",
			},
			{
				label: "A-B-A-stale-request",
				reps: [epochRep],
				config: grantWitness(3, 1, "StaleAfterAtoBtoA"),
				invariant: "StaleAfterAtoBtoA",
			},
			{
				label: "retired-proxy-remains-reachable",
				reps: [routeRep],
				config: grantWitness(3, 1, "NoLateStart"),
				invariant: "NoLateStart",
			},
			{
				label: "old-proxy-after-successor",
				reps: [routeRep],
				config: grantWitness(3, 1, "NoOldProxyAfterSuccessor"),
				invariant: "NoOldProxyAfterSuccessor",
			},
		],
		{ printStderr: true },
	);
	if (
		grantCfg.split("MaxEpochs = 3").length !== 2 ||
		grantCfg.split("RequestSlots = 1").length !== 2
	)
		throw new Error("IacGrant concurrency bounds changed");
	const concCfg = grantCfg
		.replace("MaxEpochs = 3", "MaxEpochs = 2")
		.replace("RequestSlots = 1", "RequestSlots = 2");
	const concDir = join(scratch, "grant-two-requests");
	mkdirSync(concDir);
	writeFileSync(join(concDir, "IacGrant.tla"), grantSource);
	writeFileSync(join(concDir, "IacGrant.cfg"), concCfg);
	const concResult = check("IacGrant", concDir, join(concDir, "states"));
	process.stdout.write(concResult.stdout);
	process.stderr.write(concResult.stderr);
	if (concResult.status !== 0)
		throw new Error("IacGrant two-request model checking failed");
	const oneDrained: Replacement = [allReqs, allReqs.replace("\\A r", "\\E r")];
	runCase(
		"IacGrant",
		grantSource,
		concCfg,
		{
			label: "drain-one-of-two",
			reps: [oneDrained],
			invariant: "NoRetiredOutstanding",
		},
		"grant-drain-one-of-two",
	);
	runCase(
		"IacGrant",
		grantSource,
		grantWitness(2, 2, "TwoConcurrentRequestsUnreachable"),
		{
			label: "two-concurrent-requests",
			invariant: "TwoConcurrentRequestsUnreachable",
		},
		"grant-two-concurrent-requests",
	);
	runCase(
		"IacGrant",
		grantSource,
		grantWitness(2, 2, "NoPartialConcurrentDrain"),
		{
			label: "one-completes-one-still-running",
			reps: [oneDrained],
			invariant: "NoPartialConcurrentDrain",
		},
		"grant-one-completes",
	);

	const sharedCfg = load(alchemyDir, "SharedMapping").config;
	runModelSuite(
		"SharedMapping",
		alchemyDir,
		[
			{
				label: "external",
				reps: [
					["/\\ owned /\\ ~shared", "/\\ (owned \\/ external) /\\ ~shared"],
				],
				config: cfgOf("", "NoExternalAlias"),
				invariant: "NoExternalAlias",
			},
			{
				label: "undeclared",
				reps: [
					[
						"/\\ (declared \\/ graphValidated) /\\ exact /\\ writes = 0",
						"/\\ exact /\\ writes = 0",
					],
				],
				config: cfgOf("", "ShareExactAndDeclared"),
				invariant: "ShareExactAndDeclared",
			},
			{
				label: "hidden",
				reps: [
					[
						"/\\ (declared \\/ graphValidated) /\\ exact /\\ writes = 0",
						"/\\ (declared \\/ graphValidated) /\\ exact",
					],
				],
				config: cfgOf("", "InventoryComplete"),
				invariant: "InventoryComplete",
			},
			{
				label: "shared-witness",
				config: `${sharedCfg}\nINVARIANT NeverShared\n`,
				invariant: "NeverShared",
				failError: "SharedMapping shared-resource state is unreachable",
				log: "SharedMapping: shared-resource witness found\n",
			},
			{
				label: "graph-witness",
				config: `${sharedCfg}\nINVARIANT NeverGraphShared\n`,
				invariant: "NeverGraphShared",
				failError: "SharedMapping graph-validated sharing is unreachable",
				log: "SharedMapping: graph-validated sharing witness found\n",
			},
		],
		{ requireNoError: true, printStdout: false },
	);

	runModelSuite(
		"AwsKvRuntime",
		alchemyDir,
		[
			{
				label: "start-without-authorization",
				reps: [
					[
						'/\\ state[c] = "idle" /\\ permit /\\ Cardinality(slots) < Limit',
						'/\\ state[c] = "idle" /\\ Cardinality(slots) < Limit',
					],
				],
				config: cfgOf(
					"CONSTANTS Calls = {c1, c2, c3}\n          Limit = 2\n",
					"StartedAuthorized",
				),
				invariant: "StartedAuthorized",
			},
			{
				label: "release-on-timeout",
				reps: [
					[
						"/\\ UNCHANGED <<slots, permit, op, admitted, verified>>",
						"/\\ slots' = slots \\ {c} /\\ UNCHANGED <<permit, op, admitted, verified>>",
					],
				],
				config: cfgOf(
					"CONSTANTS Calls = {c1, c2, c3}\n          Limit = 2\n",
					"OutstandingRetainsSlot",
				),
				invariant: "OutstandingRetainsSlot",
			},
			{
				label: "skip-revalidation",
				reps: [
					[
						'IF permit /\\ verified[c] THEN "success" ELSE IF op[c] = "write" THEN "unknown" ELSE "unavailable"',
						'"success"',
					],
				],
				config: cfgOf(
					"CONSTANTS Calls = {c1, c2, c3}\n          Limit = 2\n",
					"SuccessReverified",
				),
				invariant: "SuccessReverified",
			},
			{
				label: "witness",
				config:
					"SPECIFICATION Spec\nCONSTANTS Calls = {c1, c2, c3}\n          Limit = 2\nCHECK_DEADLOCK FALSE\nINVARIANT NeverReadyAfterRevocation\n",
				invariant: "NeverReadyAfterRevocation",
				failError: "AwsKvRuntime revocation after transport is unreachable",
				log: "AwsKvRuntime: revocation after transport witness found\n",
			},
		],
		{ requireNoError: true },
	);

	const s3Body = "CONSTANT MaxBytes = 1\n";
	runModelSuite(
		"AwsS3Objects",
		alchemyDir,
		[
			{
				label: "skip-size-check",
				reps: [
					[
						"Size(body) <= MaxBytes /\\ metadata = Digest(body)",
						"metadata = Digest(body)",
					],
				],
				config: cfgOf(s3Body, "SuccessfulReadsAreBounded"),
				invariant: "SuccessfulReadsAreBounded",
			},
			{
				label: "skip-digest-check",
				reps: [
					[
						"Size(body) <= MaxBytes /\\ metadata = Digest(body)",
						"Size(body) <= MaxBytes",
					],
				],
				config: cfgOf(s3Body, "SuccessfulReadsMatchDigest"),
				invariant: "SuccessfulReadsMatchDigest",
			},
			{
				label: "empty-object-witness",
				config: cfgOf(s3Body, "NeverReadEmpty"),
				invariant: "NeverReadEmpty",
			},
			{
				label: "corrupt-object-witness",
				config: cfgOf(s3Body, "NeverReadCorruption"),
				invariant: "NeverReadCorruption",
			},
		],
		{ requireNoError: true },
	);

	const httpBody = "CONSTANTS Requests = {r1, r2}\n          Limit = 1\n";
	runModelSuite(
		"AwsHttpBindings",
		alchemyDir,
		[
			{
				label: "begin-without-grant",
				reps: [
					[
						'/\\ state[r] = "running" /\\ grant /\\ operation[r] = "none"',
						'/\\ operation[r] = "none"',
					],
				],
				config: cfgOf(httpBody, "OperationStartedAuthorized"),
				invariant: "OperationStartedAuthorized",
			},
			{
				label: "release-on-timeout",
				reps: [
					[
						"/\\ UNCHANGED <<slots, grant, operation, opResult, opVerified, opAdmitted, responseVerified>>",
						"/\\ slots' = slots \\ {r} /\\ UNCHANGED <<grant, operation, opResult, opVerified, opAdmitted, responseVerified>>",
					],
				],
				config: cfgOf(httpBody, "OutstandingRetainsSlot"),
				invariant: "OutstandingRetainsSlot",
			},
			{
				label: "skip-operation-revalidation",
				reps: [
					[
						'IF state[r] = "running" /\\ grant THEN "success" ELSE "unknown"',
						'"success"',
					],
				],
				config: cfgOf(httpBody, "OperationSuccessVerified"),
				invariant: "OperationSuccessVerified",
			},
			{
				label: "skip-response-revalidation",
				reps: [['IF grant THEN "success" ELSE "unavailable"', '"success"']],
				config: cfgOf(httpBody, "ResponseSuccessVerified"),
				invariant: "ResponseSuccessVerified",
			},
			{
				label: "in-flight-after-timeout",
				config: cfgOf(httpBody, "NeverPendingAfterTimeout"),
				invariant: "NeverPendingAfterTimeout",
			},
			{
				label: "successful-response",
				config: cfgOf(httpBody, "NeverSuccessfulResponse"),
				invariant: "NeverSuccessfulResponse",
			},
		],
		{ requireNoError: true },
	);

	const ingressBody =
		"CONSTANTS Requests = {r1, r2}\n          Limit = 1\n          MaxUnits = 1\n";
	runModelSuite(
		"AwsHttpIngress",
		alchemyDir,
		[
			{
				label: "dispatch-oversized",
				reps: [
					[
						'/\\ state[r] = "reading" /\\ ~timedOut[r] /\\ units[r] <= MaxUnits',
						'/\\ state[r] = "reading" /\\ ~timedOut[r]',
					],
				],
				config: cfgOf(ingressBody, "NoOversizedDispatch"),
				invariant: "NoOversizedDispatch",
			},
			{
				label: "release-on-read-timeout",
				reps: [
					[
						'TimeoutRead(r) ==\n  /\\ state[r] = "reading"\n  /\\ state\' = [state EXCEPT ![r] = "canceling"]\n  /\\ timedOut\' = [timedOut EXCEPT ![r] = TRUE]\n  /\\ response\' = [response EXCEPT ![r] = "timeout"]\n  /\\ UNCHANGED <<slots, units, dispatched>>',
						'TimeoutRead(r) ==\n  /\\ state[r] = "reading"\n  /\\ state\' = [state EXCEPT ![r] = "canceling"]\n  /\\ timedOut\' = [timedOut EXCEPT ![r] = TRUE]\n  /\\ response\' = [response EXCEPT ![r] = "timeout"]\n  /\\ slots\' = slots \\ {r} /\\ UNCHANGED <<units, dispatched>>',
					],
				],
				config: cfgOf(ingressBody, "OutstandingRetainsSlot"),
				invariant: "OutstandingRetainsSlot",
			},
			{
				label: "timeout-witness",
				config: cfgOf(ingressBody, "NeverTimedOut"),
				invariant: "NeverTimedOut",
			},
			{
				label: "dispatch-witness",
				config: cfgOf(ingressBody, "NeverDispatched"),
				invariant: "NeverDispatched",
			},
		],
		{ requireNoError: true },
	);

	const secretBody =
		"CONSTANTS Tokens = {t1, t2}\n          Payloads = {p1, p2}\n";
	runModelSuite(
		"AwsSecretVersions",
		alchemyDir,
		[
			{
				label: "overwrite-version",
				reps: [
					[
						'/\\ state \\in {"running", "timedout"} /\\ versions[token] = "none"',
						'/\\ state \\in {"running", "timedout"}',
					],
				],
				config: cfgOf(secretBody, "OneVersionPerToken"),
				invariant: "OneVersionPerToken",
			},
			{
				label: "release-on-timeout",
				reps: [
					[
						"/\\ UNCHANGED <<slot, grant, token, payload, versions, writes, responseVerified>>",
						"/\\ slot' = FALSE /\\ UNCHANGED <<grant, token, payload, versions, writes, responseVerified>>",
					],
				],
				config: cfgOf(secretBody, "TimeoutRetainsSlot"),
				invariant: "TimeoutRetainsSlot",
			},
			{
				label: "skip-grant-check",
				reps: [['IF grant THEN "success" ELSE "unknown"', '"success"']],
				config: cfgOf(secretBody, "SuccessIsConfirmed"),
				invariant: "SuccessIsConfirmed",
			},
			{
				label: "success-witness",
				config: cfgOf(secretBody, "NeverSuccess"),
				invariant: "NeverSuccess",
			},
			{
				label: "timeout-witness",
				config: cfgOf(secretBody, "NeverTimeout"),
				invariant: "NeverTimeout",
			},
		],
		{ requireNoError: true },
	);

	const orderingBody =
		"CONSTANTS Versions = {v1, v2, v3}\n          Times = {1, 2, 3}\n";
	runModelSuite(
		"AwsSecretOrdering",
		alchemyDir,
		[
			{
				label: "ignore-order",
				reps: [["Unique(o) /\\ Sorted(o)", "Unique(o)"]],
				config: cfgOf(orderingBody, "NewestFirst"),
				invariant: "NewestFirst",
			},
			{
				label: "accept-tie",
				reps: [['IF Distinct THEN "success" ELSE "unavailable"', '"success"']],
				config: cfgOf(orderingBody, "TieRejected"),
				invariant: "TieRejected",
			},
			{
				label: "success-witness",
				config: cfgOf(orderingBody, "NeverSuccess"),
				invariant: "NeverSuccess",
			},
			{
				label: "unavailable-witness",
				config: cfgOf(orderingBody, "NeverUnavailable"),
				invariant: "NeverUnavailable",
			},
		],
		{ requireNoError: true },
	);

	const httpSecretBody = "CONSTANTS Tokens = {t1, t2}\n";
	runModelSuite(
		"AwsHttpSecret",
		alchemyDir,
		[
			{
				label: "skip-recheck",
				reps: [
					[
						'IF request = "active" /\\ grant THEN "success" ELSE "unknown"',
						'"success"',
					],
				],
				config: cfgOf(httpSecretBody, "SuccessVerified"),
				invariant: "SuccessVerified",
			},
			{
				label: "lose-write-id",
				reps: [['THEN "none" ELSE token', 'THEN "none" ELSE "none"']],
				config: cfgOf(httpSecretBody, "UnknownIdentifiesWrite"),
				invariant: "UnknownIdentifiesWrite",
			},
			{
				label: "unknown-witness",
				config: cfgOf(httpSecretBody, "NeverUnknown"),
				invariant: "NeverUnknown",
			},
			{
				label: "success-witness",
				config: cfgOf(httpSecretBody, "NeverSuccess"),
				invariant: "NeverSuccess",
			},
		],
		{ requireNoError: true },
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
