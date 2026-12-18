import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	countedReplace,
	pythonRepr,
	REPO_ROOT,
	replaceEvery,
	replaceOnce,
	replacePattern,
	repoPath,
	say,
	tail,
	vitestFailed,
	vitestIn,
	vitestPassed,
	withScratchPackage,
} from "../../../../scripts/checks/mutation-harness.mts";

type Mutate = (text: string) => string;

const config = fileURLToPath(
	new URL("../models/vitest.config.mts", import.meta.url),
);
const original = repoPath(
	"packages/internal/economics/broker/src/yard-placement/deploy.ts",
);

const replace = (text: string, before: string, after: string) =>
	countedReplace(
		text,
		before,
		after,
		1,
		(found) => `expected one ${pythonRepr(before)}, found ${found}`,
	);

function first(text: string, before: string, after: string): string {
	const at = text.indexOf(before);
	if (at < 0) throw new Error(`not found ${pythonRepr(before)}`);
	return text.slice(0, at) + replaceOnce(text.slice(at), before, after);
}

function selection(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/const quote = quotes\.find\([\s\S]*?\n\s*\);/,
		"const quote = quotes[0];",
	);
	if (found !== 2) throw new Error(`quote selectors found ${found}`);
	return changed;
}

const freshness = (text: string) =>
	replaceEvery(
		replaceEvery(text, "validateHostingQuote(quote, context.now());", ""),
		"validateHostingQuote(hostingQuote, hostingBudget.now());",
		"",
	);

function final(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/if \(!paidContextCurrent\(\)\)\s*throw new Error\(\s*"hosting context changed (?:before receipt|during receipt freshness check); reconcile reservation",\s*\);/,
		"",
	);
	if (found !== 2) throw new Error(`final guards found ${found}`);
	return changed;
}

function hold(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/throw new Error\(\s*"hosting evidence changed while the hold was created; reconcile reservation",\s*\);/,
		'{ context.authority.release(reservationId, true, "incorrect-release"); throw new Error("incorrect release"); }',
		1,
	);
	if (found !== 1) throw new Error("hold guard not found");
	return changed;
}

function claim(text: string): string {
	const found = [
		...text.matchAll(
			/if \(!paidContextCurrent\(\) \|\| !generationAuthorityCurrent\(\)\)\s*throw new Error\(\s*"hosting context changed before generation claim; reconcile reservation",\s*\);/g,
		),
	];
	if (found.length !== 2) throw new Error(`claim guards found ${found.length}`);
	const match = found[1];
	const start = match?.index ?? 0;
	return text.slice(0, start) + text.slice(start + (match?.[0].length ?? 0));
}

function workBinding(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/if \(quote.workDigest !== workDigest\)\s*throw new Error\(\s*"hosting quote does not bind selected work and generation plan",\s*\);/,
		"",
		1,
	);
	if (found !== 1) throw new Error("work binding guard not found");
	return changed;
}

function planClaim(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/if \(!generationAuthorityCurrent\(\)\)\s*throw new Error\(\s*"generation authority changed after quote approval; reconcile reservation",\s*\);/,
		"",
		1,
	);
	const guard = " || !generationAuthorityCurrent()";
	if (found !== 1 || changed.split(guard).length - 1 < 2)
		throw new Error("generation claim guards not found");
	return replaceOnce(replaceOnce(changed, guard, ""), guard, "");
}

function signal(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/return rejectAfterGeneration\(\s*"placement",\s*"yard-generation-uncertain",\s*error instanceof Error\s*\? error\.message\s*:\s*"generation signals unavailable",\s*\);/,
		"throw error;",
		1,
	);
	if (found !== 1) throw new Error("signal guard not found");
	return changed;
}

const cases: readonly (readonly [string, Mutate, string, string])[] =
	[
	["selection", selection, "yard-funded-quote-race.test.ts", "different Yard or provider"],
	["policy-quote", (text) => first(text, "toJsonString(HostingQuoteSchema, policyQuote) !== expectedQuote ||", ""), "yard-funded-quote-race.test.ts", "changed provider while policy"],
	["quote-id", (text) => replace(text, "proof.quoteId !== quote.quoteId ||", ""), "yard-policy-quote-binding.test.ts", "complete quote content"],
	["quote-digest", (text) => replace(text, "proof.quoteDigest !== quoteDigest ||", ""), "yard-policy-quote-binding.test.ts", "complete quote content"],
	["work-binding", workBinding, "yard-quote-work-binding.test.ts", "binds a Yard quote"],
	["work-after-generation", workBinding, "yard-event-store-folds.test.ts", "changed-work-after-generation"],
	["plan-before-claim", planClaim, "yard-event-store-folds.test.ts", "changed-plan-before-claim"],
	["source-quote", (text) => replace(text, "quoteKey(hostingBudget.quotes) === quotesDigest", "true"), "yard-funded-quote-race.test.ts", "changed source quote while policy"],
	["policy-authority", (text) => replace(text, "deps.authorizeHosting === paidAuthority &&", "true &&"), "yard-funded-quote-race.test.ts", "changed authority while policy"],
	["budget", (text) => first(text, "deps.hostingBudget === hostingBudget &&", "true &&"), "yard-funded-quote-race.test.ts", "changed budget while policy"],
	["budget-authority", (text) => replace(text, "hostingBudget.authority === budgetAuthority &&", "true &&"), "yard-funded-quote-race.test.ts", "changed budget authority while policy"],
	["reserve-method", (text) => replace(text, "budgetAuthority?.reserve === budgetReserve &&", "true &&"), "yard-funded-quote-race.test.ts", "changed reserve method while policy"],
	["uncertain-method", (text) => replace(text, "budgetAuthority?.uncertain === budgetUncertain &&", "true &&"), "yard-funded-quote-race.test.ts", "changed uncertain method while policy"],
	["persistence", (text) => replace(text, "budgetAuthority?.persistence === budgetPersistence &&", "true &&"), "yard-funded-quote-race.test.ts", "changed persistence while policy"],
	["clock", (text) => replace(text, "hostingBudget.now === budgetClock &&", "true &&"), "yard-funded-quote-race.test.ts", "changed clock while policy"],
	["catalog", (text) => first(text, "deps.catalog.catalogHash === catalogHash &&", "true &&"), "yard-funded-quote-race.test.ts", "changed catalog while policy"],
	["owner", (text) => first(text, "deps.ownerTenantId === ownerTenant &&", "true &&"), "yard-funded-quote-race.test.ts", "changed owner while policy"],
	["reserved-quote", (text) => replace(text, "toJsonString(HostingQuoteSchema, reservedQuote) !== expectedQuote ||", ""), "yard-funded-quote-race.test.ts", "retains a new hold and refuses changed reserved quote"],
	["freshness", freshness, "yard-funded-quote-race.test.ts", "retains a new hold and refuses changed expiry"],
	["final-fence", final, "yard-funded-quote-race.test.ts", "after funded admission and before the receipt"],
	["hold", hold, "yard-funded-quote-race.test.ts", "retains a new hold and refuses changed reserved quote"],
	["lookup", (text) => replace(text, "throw new Error(\"hosting budget evidence is unavailable\");", "return costs;"), "yard-event-store-folds.test.ts", "lookup-unavailable"],
	["mark-uncertain", (text) => replace(text, "budgetUncertain.call(budgetAuthority, reservationId);", "void budgetUncertain;"), "yard-event-store-folds.test.ts", "missing-residual"],
	["report-uncertain", (text) => replaceEvery(text, "; uncertain status could not be recorded; reconcile the hold", "; reconcile required"), "yard-event-store-folds.test.ts", "uncertain-write-failed"],
	["original-authority", (text) => replace(text, "budgetUncertain.call(budgetAuthority, reservationId);", "deps.hostingBudget?.authority.uncertain(reservationId);"), "yard-event-store-folds.test.ts", "context-after-generation"],
	["claim-fence", claim, "yard-event-store-folds.test.ts", "context-before-claim"],
	["signals", signal, "yard-event-store-folds.test.ts", "signals-unavailable"]
];

await withScratchPackage(
	"hobo-yard-funded-mutants-",
	repoPath("packages/internal/economics/broker"),
	"broker",
	async (scratch) => {
		const target = path.join(scratch, "src/yard-placement/deploy.ts");
		const run = (test: string, pattern: string) =>
			vitestIn(
				REPO_ROOT,
				[
					`test/${test}`,
					"--root",
					scratch,
					"--config",
					config,
					"--maxWorkers=1",
					"--no-file-parallelism",
					"-t",
					pattern,
				],
				90_000,
			);
		const control = await run(
			"yard-funded-quote-race.test.ts",
			"changed provider while policy",
		);
		if (!vitestPassed(control))
			throw new Error(
				`unmodified control failed:\n${tail(control.output, 2200)}`,
			);
		say("Unmodified control passed");
		const selected = process.env.MUTATION_CASE;
		for (const [name, mutate, test, pattern] of cases) {
			if (selected && selected !== name) continue;
			writeFileSync(target, mutate(readFileSync(original, "utf8")));
			const result = await run(test, pattern);
			if (!vitestFailed(result, `test/${test}`))
				throw new Error(
					`${name} did not fail the expected running test (${result.status}):\n${tail(result.output, 2200)}`,
				);
			say(`Expected real-code failure: ${name}`);
		}
	},
);
