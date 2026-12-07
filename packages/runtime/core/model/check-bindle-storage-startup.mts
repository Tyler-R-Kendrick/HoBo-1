import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertTlcExited,
	runBoundedTlc,
} from "../../../../scripts/lib/bounded-tlc.ts";

const configured = process.env.HOBO_TLA_TOOLS;
if (!configured) throw new Error("Set HOBO_TLA_TOOLS to tla2tools 1.7.4");
const jar = resolve(configured);
if (
	createHash("sha256").update(readFileSync(jar)).digest("hex") !==
	"936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
)
	throw new Error("TLA+ tool digest does not match the pinned release");
const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "BindleStorageStartup.tla"), "utf8");
const config = readFileSync(join(root, "BindleStorageStartup.cfg"), "utf8");
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-bindle-storage-startup-model-"),
);

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

function check(name: string, source: string, cfg: string, invariant?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, source.replaceAll("BindleStorageStartup", name));
	writeFileSync(`${path}.cfg`, cfg);
	const result = runBoundedTlc(
		jar,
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
	assertTlcExited(result);
	const output = `${result.stdout}\n${result.stderr}`;
	if (invariant === undefined) {
		if (result.status !== 0 || !output.includes("No error has been found"))
			throw new Error(`${name} failed:\n${output}`);
		process.stdout.write(
			`${name}: ${output.match(/\d+ states generated, \d+ distinct states found/u)?.[0] ?? "checked"}\n`,
		);
		return;
	}
	if (
		result.status === 0 ||
		!output.includes(`Invariant ${invariant} is violated`)
	)
		throw new Error(`${name} did not violate ${invariant}:\n${output}`);
	process.stdout.write(`${name}: ${invariant} counterexample found\n`);
}

try {
	check("BindleStorageStartup", model, config);
	check(
		"BindleStorageStartupFenceMutation",
		mutate(
			String.raw`start' = "unknown" /\ active' = {}`,
			String.raw`start' = "unknown" /\ active' = selected`,
		),
		config,
		"FailureFencesAll",
	);
	check(
		"BindleStorageStartupUnboundMutation",
		mutate(
			String.raw`/\ occupied = {} /\ requested = selected`,
			String.raw`/\ occupied = {}`,
		),
		config,
		"PublishedOnlyBound",
	);
	check(
		"BindleStorageStartupWitnessStarted",
		model,
		`${config}\nINVARIANT WitnessStarted\n`,
		"WitnessStarted",
	);
	check(
		"BindleStorageStartupWitnessFailure",
		model,
		`${config}\nINVARIANT WitnessFailure\n`,
		"WitnessFailure",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
