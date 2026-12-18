import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fromBinary, fromJson, toBinary } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import { HostingPlanningInputSchema } from "../src/_generated/hosting_planning_pb.js";
import { createHostingPlanningPass } from "../src/planner/hosting-budget.js";
import type { ResourceDefinition } from "../src/registry/catalog.js";

const definition: ResourceDefinition = {
	id: "a",
	providerId: "a",
	port: "compute",
	features: ["http"],
	regions: ["us"],
	specificity: 1,
	priority: 0,
	satisfies: () => ({ kind: "full" }),
};
const fixtures = [
	"valid-input",
	"invalid-component-bound",
	"invalid-missing-payer",
];
function fixtureUrl(name: string) {
	return new URL(
		`../contracts/hosting-budget-fixtures/${name}.json`,
		import.meta.url,
	);
}
function parse(name: string) {
	const wire = fromJson(
		HostingPlanningInputSchema,
		JSON.parse(readFileSync(fixtureUrl(name), "utf8")),
	);
	if (!wire.budget) throw new Error("fixture budget missing");
	return { ...wire, budget: wire.budget };
}

function vetInput(input: string) {
	const cue = process.env.HOBO_CUE_BIN ?? "cue";
	const directory = mkdtempSync(join(tmpdir(), "hobo-cue-"));
	const inputPath = join(directory, "input.json");
	writeFileSync(inputPath, input);
	const result = spawnSync(
		cue,
		[
			"vet",
			"-d",
			"#HostingPlanningInput",
			fileURLToPath(
				new URL("../data-models/hosting_planning.cue", import.meta.url),
			),
			inputPath,
		],
		{ encoding: "utf8" },
	);
	rmSync(directory, { recursive: true, force: true });
	if (result.error) throw result.error;
	return result;
}
describe("hosting planning CUE and generated-record corpus", () => {
	it.each(fixtures)("checks actual record %s with CUE", (name) => {
		const result = vetInput(readFileSync(fixtureUrl(name), "utf8"));
		expect(result.status, result.stderr).toBe(name === "valid-input" ? 0 : 1);
	});
	it.each([
		["item", "id"],
		["item", "costClass"],
		["item", "providerAccountId"],
		["quote", "id"],
		["quote", "providerAccountId"],
		["quote", "source"],
	] as const)(
		"refuses a blank %s %s in the declaration and funded wire receipt",
		(owner, field) => {
			const json = JSON.parse(readFileSync(fixtureUrl("valid-input"), "utf8"));
			const quote = json.quotes[0];
			const record = owner === "item" ? quote.components[0] : quote;
			record[field] = " \t\u00a0";
			const declaration = vetInput(JSON.stringify(json));
			expect.soft(declaration.status, declaration.stderr).toBe(1);
			const decoded = fromJson(HostingPlanningInputSchema, json);
			const wire = fromBinary(
				HostingPlanningInputSchema,
				toBinary(HostingPlanningInputSchema, decoded),
			);
			if (!wire.budget) throw new Error("fixture budget missing");
			const plan = createHostingPlanningPass({ ...wire, budget: wire.budget });
			expect
				.soft(() => plan.commit("app", definition))
				.toThrowError(
					expect.objectContaining({ code: "budget.invalid-evidence" }),
				);
			expect(plan.commitment().reservedMicros).toBe(0);
		},
	);
	it.each(["fixedCostMicros", "transitionCostMicros"])(
		"rejects unitemized quote field %s during JSON decoding",
		(field) => {
			const json = JSON.parse(readFileSync(fixtureUrl("valid-input"), "utf8"));
			json.quotes[0][field] = 50;
			expect(() => fromJson(HostingPlanningInputSchema, json)).toThrow(field);
		},
	);
	it("preserves payer attribution when the generated wire record is parsed", () => {
		const allocation = createHostingPlanningPass(parse("valid-input")).commit(
			"app",
			definition,
		);
		expect(allocation.providerCharges).toEqual([
			{ providerAccountId: "account:a", expectedMicros: 0, reservedMicros: 0 },
			{ providerAccountId: "source", expectedMicros: 50, reservedMicros: 60 },
		]);
	});
	it.each(fixtures.slice(1))(
		"refuses the same invalid corpus record %s at runtime",
		(name) => {
			expect(() =>
				createHostingPlanningPass(parse(name)).commit("app", definition),
			).toThrow();
		},
	);
});
