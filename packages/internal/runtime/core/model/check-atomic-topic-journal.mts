import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	assertModelCheckExited,
	runBoundedModelCheck,
} from "../../../../../scripts/lib/model-check.mts";

const directory = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(directory, "AtomicTopicJournal.tla"), "utf8");
const config = readFileSync(join(directory, "AtomicTopicJournal.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-atomic-topic-journal-model-"));

function check(name: string, model: string, cfg: string, violation?: string) {
	const path = join(scratch, name);
	writeFileSync(`${path}.tla`, model.replaceAll("AtomicTopicJournal", name));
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
	check("AtomicTopicJournal", source, config);
	const before = '/\\ phase[p] = "read" /\\ readRevision[p] = revision';
	if (source.split(before).length !== 2)
		throw new Error("mutation target changed");
	check(
		"AtomicTopicJournalNoCas",
		source.replace(before, '/\\ phase[p] = "read"'),
		config,
		"AcknowledgedRetained",
	);
	for (const invariant of [
		"NoUnknownCommitted",
		"NoUnknownUncommitted",
		"NoConcurrentRead",
	] as const)
		check(
			`AtomicTopicJournalWitness${invariant}`,
			source,
			`${config}\nINVARIANT ${invariant}\n`,
			invariant,
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
