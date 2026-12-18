import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
	cueParser,
	type GeneratedValidator,
} from "../../packages/internal/core/kernel/src/cue.ts";
import {
	packageSchema,
	typeName,
	validatorSource,
} from "../schema-tools/src/cue-ts.ts";

type Batch = Readonly<{
	name: string;
	schema: JsonObject;
	docs: readonly string[];
}>;

const scratch = await mkdtemp(join(tmpdir(), "hobo-cue-verdicts-"));
let index = 0;
try {
	for await (const line of createInterface({ input: process.stdin })) {
		if (line.trim() === "") continue;
		const batch = JSON.parse(line) as Batch;
		const file = join(scratch, `v${index++}.mjs`);
		const pkg = packageSchema("https://cue.hobo.invalid/verdicts/", [
			{
				name: batch.name,
				package: "verdicts",
				file: "verdicts.cue",
				line: 1,
				supported: true,
				schema: batch.schema,
			},
		]);
		await writeFile(file, validatorSource(pkg, ""));
		const module = (await import(pathToFileURL(file).href)) as Record<
			string,
			GeneratedValidator
		>;
		const validate = module[typeName(batch.name)];
		if (!validate) throw new Error(`no validator exported for ${batch.name}`);
		const parser = cueParser(batch.name, validate);
		const verdicts = batch.docs.map((doc) => {
			const result = parser.check(JSON.parse(doc));
			return result.ok
				? { ok: true }
				: { ok: false, violation: result.violations[0] };
		});
		process.stdout.write(`${JSON.stringify(verdicts)}\n`);
	}
} finally {
	await rm(scratch, { recursive: true, force: true });
}
