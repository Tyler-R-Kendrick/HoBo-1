import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkGherkinQuality } from "../lib/feature-quality.mts";
import { pickPrimaryCommand, type DiscoveryReport } from "../lib/code-discovery.mts";
import { buildExperienceCatalog } from "../lib/experience-catalog.mts";
import type { SurfaceMap } from "../lib/surface-map.mts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("gherkin quality", () => {
	it("flags template-only When", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "oxp-gq-"));
		writeFileSync(
			path.join(dir, "x-developer.feature"),
			`@optimizexp @dx @persona:developer @interface:cli
Feature: x
  Scenario: a
    When I exercise the surface as this persona would
    Then I receive clear status about what happened
  Scenario: b
    When I exercise the surface as this persona would
    Then I receive clear status about what happened
`,
		);
		const r = checkGherkinQuality(dir);
		assert.equal(r.ok, false);
		assert.equal(r.templateOnly, true);
	});

	it("accepts concrete commands and observable outcomes", () => {
		const dir = mkdtempSync(path.join(tmpdir(), "oxp-gq2-"));
		const body = [
			"@optimizexp @dx @persona:developer @interface:cli",
			"Feature: Help",
			"  Scenario: Show help",
			"    When I run `hobo --help`",
			'    Then stdout contains "Usage"',
			"  Scenario: Find deployment options",
			"    When I run `hobo up --help`",
			'    Then stdout contains "hobo up"',
		].join("\n");
		writeFileSync(path.join(dir, "hobo-help-developer.feature"), body);
		const result = checkGherkinQuality(dir);
		assert.equal(result.ok, true, result.problems.join("; "));
	});
});

describe("pickPrimaryCommand preference", () => {
	it("prefers the hobo shell over agent:check script", () => {
		const report: DiscoveryReport = {
			featureId: "hobo-doctor",
			seed: "agent inventory for coding agent",
			scannedAt: new Date().toISOString(),
			packageScripts: ["agent:check", "eval:agent:mock"],
			notes: [],
			bindings: [
				{
					kind: "package-script",
					id: "script:agent:check",
					scriptName: "agent:check",
					command: "pnpm run agent:check",
					confidence: "high",
					reason: "keyword",
					implementsSteps: [],
				},
				{
					kind: "shell-command",
					id: "shell:hobo doctor",
					command: "hobo doctor",
					confidence: "high",
					reason: "product CLI",
					implementsSteps: [],
				},
			],
		};
		const p = pickPrimaryCommand(report);
		assert.ok(p);
		assert.match(p!.command ?? "", /hobo doctor/);
	});
});

describe("experience catalog", () => {
	it("includes cold-start and help P0 for interactive product", () => {
		const map: SurfaceMap = {
			schemaVersion: 1,
			projectId: "hobo",
			scannedAt: new Date().toISOString(),
			productName: "hobo",
			packageDir: "apps/cli",
			binaries: [{ name: "hobo", binPath: "/tmp/hobo.js" }],
			defaultEntry: {
				command: "hobo",
				interactive: true,
				driver: "tui",
				notes: "test",
			},
			nonInteractiveHelp: { command: "hobo --help", driver: "cli" },
			commands: [
				{ id: "help", argv: ["help"], kind: "discoverability" },
				{ id: "agent", argv: ["agent"], kind: "verb" },
			],
			interactiveSurfaces: [
				{ id: "default-tty-chat", entry: "bare-tty", driver: "tui" },
			],
			requiredJourneys: ["default-entry-cold-start", "help-discoverability"],
			probes: [],
		};
		const cat = buildExperienceCatalog({
			project: { id: "hobo", path: "apps/cli", kind: "package", label: "hobo" },
			personaIds: ["developer"],
			surfaceMap: map,
		});
		assert.ok(
			cat.experiences.some((e) => e.experienceId === "cold-start-tty-chat"),
		);
		assert.ok(
			cat.experiences.some((e) => e.experienceId === "help-discoverability"),
		);
		assert.ok(cat.experiences.every((e) => e.priority === "P0" || e.priority === "P1" || e.priority === "P2"));
	});
});
