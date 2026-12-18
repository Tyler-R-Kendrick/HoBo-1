import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsViteMapping.tla"), "utf8");
const config = readFileSync(join(root, "AwsViteMapping.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-vite-model-"));
function replaceOnce(source: string, before: string, after: string): string {
	if (source.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return source.replace(before, after);
}
function check(name: string, source: string, cfg: string, invariant?: string) {
	const base = join(scratch, name);
	writeFileSync(`${base}.tla`, source.replaceAll("AwsViteMapping", name));
	writeFileSync(`${base}.cfg`, cfg);
	const result = runBoundedModelCheck(
		[
			"-workers",
			"1",
			"-metadir",
			`${base}-states`,
			"-config",
			`${base}.cfg`,
			`${base}.tla`,
		],
		scratch,
	);
	assertModelCheckExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (invariant) {
		if (
			result.status === 0 ||
			!output.includes(`Invariant ${invariant} is violated`)
		)
			throw new Error(`${name} did not produce ${invariant}:\n${output}`);
		process.stdout.write(`${name}: ${invariant} counterexample found\n`);
	} else {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
	}
}
try {
	check("AwsViteMapping", model, config);
	check(
		"MissingInventoryCheck",
		replaceOnce(
			model,
			"InventoryOK == inventory = Expected /\\ liveMode",
			"InventoryOK == TRUE",
		),
		config,
		"ExactLiveMapping",
	);
	check(
		"MissingLiveMode",
		replaceOnce(
			model,
			"InventoryOK == inventory = Expected /\\ liveMode",
			"InventoryOK == inventory = Expected",
		),
		config,
		"ExactLiveMapping",
	);
	check(
		"MissingPlanVerification",
		replaceOnce(
			model,
			'/\\ phase = "mapped" /\\ SourceOK',
			'/\\ phase = "mapped"',
		),
		config,
		"SourceVerifiedAtPlan",
	);
	check(
		"MissingStartVerification",
		replaceOnce(
			model,
			'/\\ phase = "planned" /\\ SourceOK',
			'/\\ phase = "planned"',
		),
		config,
		"SourceVerifiedAtStart",
	);
	check(
		"WitnessStart",
		model,
		`${config}\nINVARIANT NeverStarted\n`,
		"NeverStarted",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
