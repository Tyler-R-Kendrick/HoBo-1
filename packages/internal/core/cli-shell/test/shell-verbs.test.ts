import { describe, expect, it } from "vitest";
import { CANONICAL_VERBS, helpText, verbHelpText } from "../src/index.js";

const canonicalVerbNames = [
	"up",
	"down",
	"dev",
	"new",
	"login",
	"connection",
	"identity",
	"trails",
	"access",
	"feature",
	"deploy",
	"ci",
	"cd",
	"fleet",
	"incident",
	"claim",
	"recipes",
	"offer",
	"plan",
	"verify",
	"can-deploy",
	"inspect",
	"logs",
	"doctor",
	"messaging",
	"codegen",
	"build",
	"collect",
	"stub",
	"drift",
	"add",
	"registry",
	"import",
	"generate",
	"sandbox",
	"test",
	"attest",
	"erase",
	"broker",
	"station",
	"serve",
	"replay",
	"derivative",
	"runbook",
];

describe("public CLI verbs", () => {
	it("lists the supported commands in the same order in the catalog and help", () => {
		expect(CANONICAL_VERBS.map(({ name }) => name)).toEqual(canonicalVerbNames);
		const rows = helpText()
			.split("Canonical verbs:\n")[1]
			?.trimEnd()
			.split("\n");
		expect(rows?.map((row) => row.trimStart().split(/\s+/u)[0])).toEqual(
			canonicalVerbNames,
		);
	});

	it("distinguishes doctor advice from permission repairs", () => {
		const help = verbHelpText("doctor");
		expect(help).toMatch(/--assist .*advice/u);
		expect(help).toMatch(/--fix .*permissions/u);
		expect(help).toContain("Neither is available with --offline");
		expect(help).toContain("hobo doctor --assist --fix");
	});

	it("directs local operators from deployment to diagnostics in the same home", () => {
		expect(verbHelpText("up")).toContain("hobo doctor");
		for (const verb of ["up", "doctor"]) {
			expect(verbHelpText(verb)).toContain("--home <path>");
		}
	});
});
