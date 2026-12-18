import { describe, expect, it } from "vitest";
import {
	committedPlans,
	frontmatterType,
	planReason,
} from "../checks/no-committed-plans.mts";

const doc = (type: string) => `---\ntype: ${type}\ntitle: "x"\n---\n\n# x\n`;

describe("plans:guard", () => {
	it("reads the frontmatter type, quoted or not, in any case", () => {
		expect(frontmatterType(doc("Implementation Plan"))).toBe(
			"implementation plan",
		);
		expect(frontmatterType(doc('"Plan"'))).toBe("plan");
		expect(frontmatterType("# no frontmatter\ntype: Plan\n")).toBeUndefined();
		expect(frontmatterType("---\ntitle: x\n---\ntype: Plan\n")).toBeUndefined();
	});

	it.each([
		"Plan",
		"Implementation Plan",
		"Delivery Plan",
		"One-Shot Agent Instruction",
	])("refuses a document typed %s", (type) => {
		expect(planReason("docs/anything/x.md", () => doc(type))).toContain(
			type.toLowerCase(),
		);
	});

	it.each([
		"Design",
		"Architecture Decision Record",
		"Review Findings",
		"Reference",
	])("allows a document typed %s", (type) => {
		expect(planReason("docs/design/x.md", () => doc(type))).toBeUndefined();
	});

	it("refuses anything in a plans directory, whatever it holds", () => {
		for (const file of [
			"plans/001-anything.md",
			"plans/notes.txt",
			"docs/plans/index.md",
			"docs/plans/x/sdlc-state.md",
		])
			expect(planReason(file, () => "")).toContain("plans directory");
	});

	it("does not read a file that cannot be a plan", () => {
		const read = () => {
			throw new Error("read");
		};
		expect(
			planReason("packages/internal/ci/core/src/policy.ts", read),
		).toBeUndefined();
		expect(planReason("packages/x/plans/a.ts", read)).toBeUndefined();
	});

	it("finds no plan among the files this repository tracks", () => {
		expect(committedPlans(false)).toEqual([]);
	});
});
