import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "YardUnpricedQuote.tla"), "utf8");
const config = readFileSync(join(root, "YardUnpricedQuote.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-yard-unpriced-model-"));

const check = createModelCheck(scratch, "YardUnpricedQuote");

try {
	check("YardUnpricedQuote", model, config);
	const mutations = [
		[String.raw`/\ (~unknown \/ candidates = 1)`, "", "UniqueUnknown"],
		[
			String.raw`/\ durable /\ quote /\ workBound /\ policy`,
			String.raw`/\ quote /\ workBound /\ policy`,
			"IssuedAuthorized",
		],
		[
			String.raw`/\ durable /\ quote /\ workBound /\ policy`,
			String.raw`/\ durable /\ workBound /\ policy`,
			"IssuedAuthorized",
		],
		[
			String.raw`/\ durable /\ quote /\ workBound /\ policy`,
			String.raw`/\ durable /\ quote /\ policy`,
			"IssuedAuthorized",
		],
		[
			String.raw`/\ durable /\ quote /\ workBound /\ policy`,
			String.raw`/\ durable /\ quote /\ workBound`,
			"IssuedAuthorized",
		],
	] as const;
	for (const [index, [before, after, invariant]] of mutations.entries()) {
		if (model.split(before).length !== 2)
			throw new Error("model mutation target changed");
		check(
			`YardUnpricedQuoteMutation${index}`,
			model.replace(before, after),
			`SPECIFICATION Spec\nCHECK_DEADLOCK FALSE\nINVARIANT ${invariant}\n`,
			invariant,
		);
	}
	for (const [index, invariant] of [
		"WitnessIssuedUnknown",
		"WitnessAmbiguousReject",
		"WitnessUnboundReject",
	].entries())
		check(
			`YardUnpricedQuoteWitness${index}`,
			model,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
