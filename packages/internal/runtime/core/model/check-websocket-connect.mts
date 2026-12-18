import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const directory = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(directory, "WebSocketConnect.tla"), "utf8");
const config = readFileSync(join(directory, "WebSocketConnect.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-websocket-connect-model-"));
function check(name: string, model: string, cfg: string, violation?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, model.replaceAll("WebSocketConnect", name));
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
	} else if (
		result.status === 0 ||
		!output.includes(`Invariant ${violation} is violated`)
	) {
		throw new Error(`${name} did not violate ${violation}:\n${output}`);
	}
	process.stdout.write(`${name}: checked\n`);
}
try {
	check("WebSocketConnect", source, config);
	for (const [index, [before, after, invariant]] of [
		[
			'Deny == /\\ phase = "idle" /\\ ~authorized',
			'Deny == /\\ phase = "connecting"',
			"DeniedBeforeDispatch",
		],
		[
			"/\\ phase' = \"connected\" /\\ opened' = TRUE",
			"/\\ phase' = \"connected\" /\\ opened' = FALSE",
			"HandleRequiresOpen",
		],
		[
			'Open == /\\ phase = "connecting" /\\ authorized',
			'Open == /\\ phase = "connecting"',
			"HandleRequiresOpen",
		],
		[
			'Timeout == /\\ phase = "connecting" /\\ phase\' = "unknown" /\\ result\' = "unknown"\n           /\\ UNCHANGED <<authorized, reserved, dispatched, opened, handle, closed>>',
			'Timeout == /\\ phase = "connecting" /\\ phase\' = "unknown" /\\ result\' = "unknown" /\\ reserved\' = FALSE\n           /\\ UNCHANGED <<authorized, dispatched, opened, handle, closed>>',
			"UnknownHoldsCapacity",
		],
	].entries()) {
		if (source.split(before).length !== 2)
			throw new Error(`mutation target changed: ${before}`);
		check(
			`WebSocketConnectMutation${index}`,
			source.replace(before, after),
			config,
			invariant,
		);
	}
	for (const witness of [
		"WitnessLateOpen",
		"WitnessConnection",
		"WitnessRevoked",
	])
		check(
			`WebSocketConnect${witness}`,
			source,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
