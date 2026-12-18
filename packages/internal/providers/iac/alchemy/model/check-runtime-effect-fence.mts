import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(root, "RuntimeEffectFence.tla"), "utf8");
const config = readFileSync(join(root, "RuntimeEffectFence.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-runtime-effect-model-"));
function check(name: string, model: string, cfg: string, violation?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, model.replaceAll("RuntimeEffectFence", name));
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
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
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
	check("RuntimeEffectFence", source, config);
	const before = String.raw`/\ checked /\ ~dispatched /\ Valid`;
	if (source.split(before).length !== 2)
		throw new Error("dispatch guard changed");
	check(
		"RuntimeEffectNoRecheck",
		source.replace(before, String.raw`/\ checked /\ ~dispatched`),
		config,
		"NoUnsafeDispatch",
	);
	const assessGuard = String.raw`/\ checked /\ ~assessed /\ ~dispatched /\ Valid`;
	if (source.split(assessGuard).length !== 2)
		throw new Error("assessment guard changed");
	check(
		"RuntimeEffectStaleAssessment",
		source.replace(
			assessGuard,
			String.raw`/\ checked /\ ~assessed /\ ~dispatched`,
		),
		config,
		"NoUnsafeAssessment",
	);
	for (const witness of [
		"WitnessDispatch",
		"WitnessAssessment",
		"WitnessRevokedAfterInspection",
	])
		check(
			`RuntimeEffect${witness}`,
			source,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
