import { CANONICAL_VERBS } from "@hobo/commands";
import { first } from "@hobo/core/total-access";
import { describe, expect, it } from "vitest";
import {
	assertToolSurfaceParity,
	capabilityForTool,
	deriveToolSurface,
	MCP_TOOL_SURFACE,
	type ToolDescriptor,
} from "../src/tool-surface.js";

describe("MCP tool surface parity with CANONICAL_VERBS", () => {
	it("derives exactly one tool per canonical verb, in order", () => {
		expect(MCP_TOOL_SURFACE.map((tool) => tool.verb)).toEqual(
			CANONICAL_VERBS.map((verb) => verb.name),
		);
		expect(MCP_TOOL_SURFACE.map((tool) => tool.name)).toEqual(
			CANONICAL_VERBS.map((verb) => verb.name),
		);
	});

	it("scopes each tool to its own hobo:mcp capability", () => {
		for (const tool of MCP_TOOL_SURFACE) {
			expect(tool.capability).toEqual(capabilityForTool(tool.name));
			expect(tool.capability.port).toBe("hobo:mcp");
			expect(tool.capability.resource).toBe(`tool:${tool.name}`);
		}
	});

	it("reports parity ok for the derived surface", () => {
		const report = assertToolSurfaceParity();
		expect(report.ok).toBe(true);
		expect(report.missing).toEqual([]);
		expect(report.extra).toEqual([]);
	});

	it("rejects swapped dispatch verbs even when the verb set is unchanged", () => {
		const surface = MCP_TOOL_SURFACE.map((tool) => {
			if (tool.name === "plan") return { ...tool, verb: "up" };
			if (tool.name === "up") return { ...tool, verb: "plan" };
			return tool;
		});
		expect(assertToolSurfaceParity(surface)).toMatchObject({
			ok: false,
			missing: [],
			extra: [],
		});
	});

	it.each([{ port: "other" }, { resource: "tool:plan" }, { verb: "read" }])(
		"rejects a mismatched up capability %o",
		(override) => {
			const surface = MCP_TOOL_SURFACE.map((tool) =>
				tool.name === "up"
					? { ...tool, capability: { ...tool.capability, ...override } }
					: tool,
			);
			expect(assertToolSurfaceParity(surface).ok).toBe(false);
		},
	);

	it("fails parity for a divergent hand-list (a dropped tool)", () => {
		const truncated = MCP_TOOL_SURFACE.slice(0, -1);
		const report = assertToolSurfaceParity(truncated);
		expect(report.ok).toBe(false);
		expect(report.missing.length).toBeGreaterThan(0);
	});

	it("fails parity for a divergent hand-list (an invented tool)", () => {
		const invented: ToolDescriptor = {
			name: "not-a-canonical-verb",
			verb: "not-a-canonical-verb",
			role: "lifecycle",
			summary: "invented tool not in CANONICAL_VERBS",
			capability: capabilityForTool("not-a-canonical-verb"),
			inputSchema: first(MCP_TOOL_SURFACE).inputSchema,
		};
		const report = assertToolSurfaceParity([...MCP_TOOL_SURFACE, invented]);
		expect(report.ok).toBe(false);
		expect(report.extra).toContain("not-a-canonical-verb");
	});

	it("deriveToolSurface tracks a mutated verb list (proving derivation, not hardcoding)", () => {
		const registry = [
			{ name: "custom-command", role: "read-only", summary: "custom" },
		] as const;
		const custom = deriveToolSurface(registry);
		expect(assertToolSurfaceParity(custom, registry).ok).toBe(true);
		expect(assertToolSurfaceParity(custom).ok).toBe(false);
		const surface = deriveToolSurface([
			{ name: "plan", role: "read-only", summary: "dry-run" },
		]);
		expect(surface).toHaveLength(1);
		expect(surface[0].name).toBe("plan");
	});
});
