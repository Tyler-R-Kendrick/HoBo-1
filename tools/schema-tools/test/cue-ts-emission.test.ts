import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
	type CueDefinition,
	emitCuePackage,
	packageSchema,
	validatorSource,
} from "../src/cue-ts.js";

const NAME = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "string",
	minLength: 1,
};

function definition(
	name: string,
	schema: CueDefinition["schema"],
	cuePackage = "p",
): CueDefinition {
	return {
		name,
		package: cuePackage,
		file: "p.cue",
		line: 1,
		supported: schema !== undefined,
		schema,
	};
}

const definitions: readonly CueDefinition[] = [
	definition("Name", NAME),
	definition("person", {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		$defs: { Name: { type: "string", minLength: 1 } },
		type: "object",
		properties: { name: { $ref: "#/$defs/Name" } },
		required: ["name"],
		additionalProperties: false,
	}),
	{
		...definition("Clock", undefined),
		unsupported: [{ construct: "builtin:time.Time", at: "p.cue:3:1" }],
	},
];

describe("CUE package emission", () => {
	it("shares one validator module per CUE package and names types for TypeScript", async () => {
		const files = await emitCuePackage(
			"pkg/data-models",
			definitions,
			"@hobo/core/cue",
		);
		expect([...files.keys()].sort()).toEqual([
			"coverage.json",
			"p/parse.ts",
			"p/types.ts",
			"p/validate.ts",
		]);
		expect(files.get("p/types.ts")).toMatch(/^export interface Person \{/m);
		expect(files.get("p/parse.ts")).toContain(
			'export type ParsedPerson = Parsed<"person", Person>;',
		);
		expect(JSON.parse(files.get("coverage.json") ?? "")).toMatchObject({
			supported: 2,
			total: 3,
			definitions: [
				{ name: "Name", supported: true },
				{ name: "person", supported: true },
				{ name: "Clock", supported: false, unsupported: [{ at: "p.cue:3:1" }] },
			],
		});
	});

	it("exports the package JSON Schema only when the package opts in", async () => {
		const plain = await emitCuePackage(
			"pkg/data-models",
			definitions,
			"@hobo/core/cue",
		);
		expect(plain.has("p/schema.ts")).toBe(false);
		const files = await emitCuePackage(
			"pkg/data-models",
			definitions,
			"@hobo/core/cue",
			{ jsonSchema: true },
		);
		expect(files.get("p/schema.ts")).toContain(
			'"$id": "https://cue.hobo.invalid/p/definitions.json"',
		);
		expect(files.get("p/schema.ts")).toMatch(/^export const definitions = \{/m);
	});

	it("compiles validators that need no runtime dependency", async () => {
		const pkg = packageSchema("https://cue.hobo.invalid/t/", definitions);
		const dir = await mkdtemp(join(tmpdir(), "cue-ts-emission-"));
		try {
			const file = join(dir, "validate.mjs");
			await writeFile(file, validatorSource(pkg, ""));
			const module = await import(pathToFileURL(file).href);
			expect(module.Person({ name: "a" })).toBe(true);
			expect(module.Person({ name: "" })).toBe(false);
			expect(module.Person({ name: "a", extra: 1 })).toBe(false);
			expect(module.Name("a")).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("refuses two lowerings of one shared definition that disagree", () => {
		expect(() =>
			packageSchema("https://cue.hobo.invalid/t/", [
				definition("A", {
					$defs: { Shared: { type: "string" } },
					$ref: "#/$defs/Shared",
				}),
				definition("B", {
					$defs: { Shared: { type: "number" } },
					$ref: "#/$defs/Shared",
				}),
			]),
		).toThrow(/Shared differently/);
	});

	it("emits separate modules for CUE packages that share a folder", async () => {
		const files = await emitCuePackage(
			"pkg/data-models",
			[definition("Name", NAME, "a"), definition("Name", NAME, "b")],
			"@hobo/core/cue",
		);
		expect(files.has("a/parse.ts") && files.has("b/parse.ts")).toBe(true);
	});
});
