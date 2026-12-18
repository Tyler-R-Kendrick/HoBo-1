import { describe, expect, it } from "vitest";
import {
	isProductionYardStage,
	isYardStage,
	parseYardStage,
	selectDatabaseBranchForStage,
	YardStageError,
} from "../src/index.js";

describe("Yard stage names", () => {
	it("accepts lowercase stage names and rejects others", () => {
		expect(isYardStage("pr-42")).toBe(true);
		expect(isYardStage("dev_alice")).toBe(true);
		expect(isYardStage("Prod")).toBe(false);
		expect(isYardStage("-dev")).toBe(false);
		expect(parseYardStage("staging")).toBe("staging");
		expect(() => parseYardStage("not a stage")).toThrow(YardStageError);
	});

	it("maps production stages to the production branch and others to previews", () => {
		expect(isProductionYardStage("prod")).toBe(true);
		expect(isProductionYardStage("production")).toBe(true);
		expect(isProductionYardStage("staging")).toBe(false);
		expect(selectDatabaseBranchForStage("prod")).toBe("main");
		expect(selectDatabaseBranchForStage("production", "trunk")).toBe("trunk");
		expect(selectDatabaseBranchForStage("pr-42")).toBe("preview-pr-42");
	});
});
