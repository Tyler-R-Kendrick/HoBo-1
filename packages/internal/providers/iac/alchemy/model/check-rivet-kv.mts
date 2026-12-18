import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const directory = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(directory, "RivetKv.tla"), "utf8");
const config = readFileSync(join(directory, "RivetKv.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-kv-model-"));

function replaceOnce(text: string, before: string, after: string): string {
	if (text.split(before).length !== 2)
		throw new Error("Rivet key-value model mutation target changed");
	return text.replace(before, after);
}

function check(
	name: string,
	model: string,
	configuration: string,
	violation?: string,
): void {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, model.replaceAll("RivetKv", name));
	writeFileSync(`${path}.cfg`, configuration);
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
		const states = output.match(
			/\d+ states generated, \d+ distinct states found/u,
		);
		process.stdout.write(`${name}: ${states?.[0] ?? "checked"}\n`);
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
	check("Kv", source, config);
	check(
		"KvRetry",
		replaceOnce(source, "Retry ==\n  /\\ FALSE", "Retry ==\n  /\\ TRUE"),
		config,
		"AtMostOneDispatch",
	);
	check(
		"KvFalseSuccess",
		replaceOnce(
			source,
			'!.phase = "done", !.outcome = "unknown"]\n\nReject ==',
			'!.phase = "done", !.outcome = "success"]\n\nReject ==',
		),
		config,
		"SuccessRequiresReceipt",
	);
	check(
		"KvEffectAfterFence",
		replaceOnce(
			source,
			"Commit ==\n  /\\ s.inFlight /\\ ~s.fenced",
			"Commit ==\n  /\\ s.inFlight",
		),
		config,
		"NoEffectAfterFence",
	);
	for (const witness of [
		"NeverLateCommit",
		"NeverLostCommittedReceipt",
		"NeverRetiredUnknown",
	] as const)
		check(
			`Witness${witness}`,
			source,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
