import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const directory = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
	join(directory, "WebSocketOutboundEvents.tla"),
	"utf8",
);
const config = readFileSync(
	join(directory, "WebSocketOutboundEvents.cfg"),
	"utf8",
);
const scratch = mkdtempSync(join(tmpdir(), "hobo-websocket-events-model-"));
function check(name: string, model: string, cfg: string, violation?: string) {
	const path = join(scratch, name);
	writeFileSync(
		`${path}.tla`,
		model.replaceAll("WebSocketOutboundEvents", name),
	);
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
	)
		throw new Error(`${name} did not violate ${violation}:\n${output}`);
	process.stdout.write(`${name}: checked\n`);
}
try {
	check("WebSocketOutboundEvents", source, config);
	for (const [index, [before, after, invariant]] of [
		[
			"/\\ ~retired /\\ ~busy /\\ Len(pending) > 0",
			"/\\ ~retired /\\ Len(pending) > 0",
			"NoOverlap",
		],
		[
			"/\\ retired' = TRUE /\\ overflow' = TRUE",
			"/\\ retired' = FALSE /\\ overflow' = TRUE",
			"OverflowRetires",
		],
		[
			"Append(processed, Head(pending))",
			"Append(processed, events[Len(events)])",
			"Ordered",
		],
		[
			'IF closing /\\ Head(pending) # "close"',
			"IF FALSE",
			"NoMessageAfterClose",
		],
	].entries()) {
		if (source.split(before).length !== 2)
			throw new Error(`mutation target changed: ${before}`);
		check(
			`WebSocketOutboundEventsMutation${index}`,
			source.replace(before, after),
			config,
			invariant,
		);
	}
	for (const witness of ["WitnessOverflow", "WitnessClose", "WitnessDropped"])
		check(
			`WebSocketOutboundEvents${witness}`,
			source,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
