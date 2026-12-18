import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const directory = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(directory, "MessagingSettlement.tla"), "utf8");
const config = readFileSync(join(directory, "MessagingSettlement.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-messaging-settlement-model-"));

function check(name: string, model: string, cfg: string, violation?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, model.replaceAll("MessagingSettlement", name));
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			`${path}-states`,
			"-config",
			`${path}.cfg`,
			`${path}.tla`,
		],
		scratch,
	);
	assertModelCheckExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (violation === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(`${name}: checked\n`);
		return;
	}
	if (
		result.status === 0 ||
		!output.includes(`Invariant ${violation} is violated`)
	)
		throw new Error(`${name} did not violate ${violation}:\n${output}`);
	process.stdout.write(`${name}: ${violation} counterexample found\n`);
}

try {
	check("MessagingSettlement", source, config);
	const cases = [
		[
			'phase \\in {"empty", "ready", "settled"}',
			'phase \\in {"empty", "ready", "settled", "pending"}',
			"ActiveNotForgotten",
		],
		[
			'phase = "ready"\n  /\\ g = lease /\\ g \\in 1..2 /\\ g \\notin sent',
			'phase \\in {"ready", "unknown"}\n  /\\ g = lease /\\ g \\in 1..2',
			"QuarantineHolds",
		],
		[
			"g = lease /\\ g \\in 1..2",
			"g <= lease /\\ g \\in 1..2",
			"CurrentGenerationOnly",
		],
		["sent' = sent \\cup {g}", "sent' = sent", "NoDuplicateDispatch"],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		if (source.split(before).length !== 2)
			throw new Error(`mutation target changed: ${before}`);
		check(
			`SettlementMutation${index}`,
			source.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of ["NoPending", "NoUnknown", "NoReplacement"] as const)
		check(
			`SettlementWitness${invariant}`,
			source,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
