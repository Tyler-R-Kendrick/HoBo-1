import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	countedReplace,
	pythonRepr,
	REPO_ROOT,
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
const test = "test/yard-event-store-folds.test.ts";

function removeChecks(
	text: string,
	pairs: readonly (readonly [string, string, number])[],
): string {
	return pairs.reduce(
		(changed, [needle, replacement, count]) =>
			countedReplace(
				changed,
				needle,
				replacement,
				count,
				(found) =>
					`expected ${count} occurrences of ${pythonRepr(needle)}, found ${found}`,
			),
		text,
	);
}

const pair =
	(unequal: string, equal: string, equals: number): Mutate =>
	(text) =>
		removeChecks(text, [
			[unequal, "false", 1],
			[equal, "true", equals],
		]);

function claim(text: string): string {
	const matches = [
		...text.matchAll(
			/if \(!paidContextCurrent\(\) \|\| !generationAuthorityCurrent\(\)\)\s*throw new Error\(\s*"hosting context changed before generation claim; reconcile reservation",\s*\);/g,
		),
	];
	if (matches.length !== 2) throw new Error("claim fences not found");
	const match = matches[1];
	const start = match?.index ?? 0;
	return text.slice(0, start) + text.slice(start + (match?.[0].length ?? 0));
}

function receipt(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/if \(generationAuthorityCurrent && !generationAuthorityCurrent\(\)\)\s*throw new Error\("generation authority changed before receipt"\);/,
		"",
	);
	if (found !== 1) throw new Error("receipt fence not found");
	return changed;
}

function initialRead(text: string): string {
	const [changed, found] = replacePattern(
		text,
		/catch \(error\) \{\s*return rejectResult\(\s*foldState,\s*emitted,\s*"placement",\s*"yard-runtime-catalog-unavailable",[\s\S]*?\);\s*\}/,
		"catch (error) { throw error; }",
		1,
	);
	if (found !== 1) throw new Error("runtime snapshot refusal not found");
	return changed;
}

const cases: readonly (readonly [string, Mutate, string])[] = [
	["policy-content", pair("contentHashOf(generationPolicy) !== generationPolicyDigest", "contentHashOf(generationPolicy) === generationPolicyDigest", 2), "generation-policy-revoked"],
	["policy-identity", pair("deps.generationPolicy !== generationPolicyInput", "deps.generationPolicy === generationPolicyInput", 2), "generation-policy-replaced"],
	["runtime-content", pair("contentHashOf(runtimeCatalog.snapshot()) !== runtimeSnapshotDigest", "contentHashOf(runtimeCatalog.snapshot()) === runtimeSnapshotDigest", 1), "generation-runtime-revoked"],
	["runtime-identity", pair("deps.runtimeCatalog !== runtimeCatalogInput", "deps.runtimeCatalog === runtimeCatalogInput", 2), "generation-runtime-catalog-replaced"],
	["runtime-method", pair("runtimeCatalog.snapshot !== runtimeSnapshotMethod", "runtimeCatalog.snapshot === runtimeSnapshotMethod", 1), "generation-snapshot-method-replaced"],
	["registry-identity", pair("deps.connectors !== connectorsInput", "deps.connectors === connectorsInput", 2), "generation-registry-replaced"],
	["registry-method", pair("connectors.get !== connectorLookup", "connectors.get === connectorLookup", 1), "generation-lookup-method-replaced"],
	["connector-identity", (text) => removeChecks(text, [["nowConnector === selectedConnector", "true", 1]]), "generation-connector-replaced"],
	["connector-method", (text) => removeChecks(text, [["nowConnector.provision === selectedProvision", "true", 1], ["selectedConnector.provision === selectedProvision", "true", 1]]), "generation-method-replaced"],
	["claim-fence", claim, "generation-policy-before-claim"],
	["receipt-fence", receipt, "generation-policy-before-receipt"],
	["initial-snapshot", initialRead, "generation-runtime-read-initial"]
];

await withScratchPackage(
	"hobo-yard-generation-mutants-",
	repoPath("packages/internal/economics/broker"),
	"broker",
	async (scratch) => {
		const target = path.join(scratch, "src/yard-placement/deploy.ts");
		const run = (pattern: string) =>
			vitestIn(
				REPO_ROOT,
				[
					test,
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
		const control = await run("generation-policy-revoked");
		if (!vitestPassed(control))
			throw new Error(
				`unmodified control failed:\n${tail(control.output, 2500)}`,
			);
		say("Unmodified control passed");
		const selected = process.env.MUTATION_CASE;
		for (const [name, mutate, pattern] of cases) {
			if (selected && selected !== name) continue;
			writeFileSync(target, mutate(readFileSync(original, "utf8")));
			const result = await run(pattern);
			if (!vitestFailed(result, test))
				throw new Error(
					`${name} did not fail the expected running test (${result.status}):\n${tail(result.output, 2500)}`,
				);
			say(`Expected real-code failure: ${name}`);
		}
	},
);
