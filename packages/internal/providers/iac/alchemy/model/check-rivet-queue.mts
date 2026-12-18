import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../../scripts/lib/model-check.mts";

const directory = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(directory, "RivetQueue.tla"), "utf8");
const config = readFileSync(join(directory, "RivetQueue.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-rivet-queue-model-"));

function replaceOnce(text: string, before: string, after: string): string {
	if (text.split(before).length !== 2)
		throw new Error("Rivet queue model mutation target changed");
	return text.replace(before, after);
}

function check(
	name: string,
	model: string,
	configuration: string,
	violation?: string,
): void {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, model.replaceAll("RivetQueue", name));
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
	check("Queue", source, config);
	check(
		"QueueStaleLease",
		replaceOnce(
			source,
			"/\\ token = s.lease /\\ s.now < s.expires",
			"/\\ TRUE",
		),
		config,
		"NoStaleMutation",
	);
	check(
		"QueueFalseDeduplication",
		replaceOnce(
			source,
			'!.reply = IF value = s.payload THEN "enqueued" ELSE "conflict"',
			'!.reply = "enqueued"',
		),
		config,
		"AcceptedPayloadMatches",
	);
	check(
		"QueueRepeatedCompletion",
		replaceOnce(
			source,
			'!.reply = "completed", !.replayed = TRUE',
			'!.reply = "completed", !.replayed = TRUE, !.completions = @ + 1',
		),
		config,
		"CompletionOnce",
	);
	for (const witness of [
		"NeverLostCompletion",
		"NeverRedelivered",
		"NeverReplayedCompletion",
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
