import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const directory = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(directory, "AwsCryptoOperation.tla"), "utf8");
const config = readFileSync(join(directory, "AwsCryptoOperation.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-crypto-model-"));

function check(name: string, model: string, cfg: string, violation?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, model.replaceAll("AwsCryptoOperation", name));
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
	check("AwsCryptoOperation", source, config);
	const cases = [
		[
			'phase = "new" /\\ authorized /\\ ~physical',
			'phase = "new" /\\ ~physical',
			"DispatchAuthorized",
		],
		[
			'phase = "pending" /\\ processed /\\ authorized /\\ physical',
			'phase = "pending" /\\ authorized /\\ physical',
			"CompletedAfterProcessing",
		],
		[
			'phase = "pending" /\\ processed /\\ authorized /\\ physical',
			'phase = "pending" /\\ processed /\\ physical',
			"DisclosureAuthorized",
		],
		[
			'phase = "new" /\\ ~physical\n  /\\ phase\' = "rejected"',
			'phase = "pending" /\\ physical\n  /\\ phase\' = "rejected"',
			"RejectedBeforeDispatch",
		],
		[
			'phase\' = "unknown"\n  /\\ UNCHANGED <<authorized, physical, processed',
			"phase' = \"unknown\" /\\ physical' = FALSE\n  /\\ UNCHANGED <<authorized, processed",
			"TimeoutKeepsCapacity",
		],
		[
			'phase \\in {"unknown", "completed", "rejected"} /\\ ~physical',
			'phase \\in {"unknown", "completed", "rejected"}',
			"SecondRequiresFreeCapacity",
		],
	] as const;
	for (const [index, [before, after, invariant]] of cases.entries()) {
		if (source.split(before).length !== 2)
			throw new Error(`mutation target changed: ${before}`);
		check(
			`AwsCryptoMutation${index}`,
			source.replace(before, after),
			config,
			invariant,
		);
	}
	for (const invariant of [
		"NoUnknownBeforeProcessing",
		"NoUnknownAfterProcessing",
		"NoCapacityRejectionAfterTimeout",
		"NoRecoveryAfterTimeout",
	] as const)
		check(
			`AwsCryptoWitness${invariant}`,
			source,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
