import { z } from "zod";

import { Rendered, replayOrRun, storedVerdict } from "./check-verdict.mts";
import type { DomainBoundaryReport as ScannedDomainReport } from "./domain-boundaries-scan.mts";
import { BoundaryVerdict } from "./package-boundaries-verdict.mts";

export const DomainBoundaryReport = z.object({
	checkedFiles: z.array(z.string()),
	checkedModels: z.array(z.string()),
	violations: z.array(
		z.object({
			file: z.string(),
			rule: z.enum([
				"domain-no-raw-io",
				"domain-no-secret-fields",
				"domain-no-host-layer-import",
				"domain-verify-required",
				"domain-story-required",
			]),
			message: z.string(),
		}),
	),
});

export interface LaneVerdict<T> {
	readonly name: string;
	readonly extraInputs: readonly string[];
	readonly keyParts: readonly string[];
	readonly schema: z.ZodType<T>;
	readonly passed: (verdict: T) => boolean;
}

const TYPESCRIPT = "node_modules/typescript/package.json";

export function oraclesVerdict(args: readonly string[]): LaneVerdict<Rendered> {
	return {
		name: "oracles",
		extraInputs: [
			"node_modules/eslint/package.json",
			"node_modules/@tanstack/eslint-plugin-oracles/package.json",
			"node_modules/@typescript-eslint/parser/package.json",
		],
		keyParts: args,
		schema: Rendered,
		passed: (verdict) => verdict.exitCode === 0,
	};
}

export function testDepsVerdict(
	args: readonly string[],
	ci: string | undefined,
): LaneVerdict<Rendered> {
	return {
		name: "test-deps",
		extraInputs: [TYPESCRIPT],
		keyParts: [...args, ci ?? ""],
		schema: Rendered,
		passed: (verdict) => verdict.exitCode === 0,
	};
}

export const docsVerdict: LaneVerdict<Rendered> = {
	name: "docs",
	extraInputs: [],
	keyParts: ["--all"],
	schema: Rendered,
	passed: (verdict) => verdict.exitCode === 0,
};

export const domainBoundariesVerdict: LaneVerdict<ScannedDomainReport> = {
	name: "domain-boundaries",
	extraInputs: [TYPESCRIPT],
	keyParts: [],
	schema: DomainBoundaryReport,
	passed: (report) => report.violations.length === 0,
};

export const packageBoundariesVerdict: LaneVerdict<BoundaryVerdict> = {
	name: "package-boundaries",
	extraInputs: [],
	keyParts: [],
	schema: BoundaryVerdict,
	passed: (verdict) => verdict.errors.length === 0,
};

export async function passedFromCache<T>(
	root: string,
	lane: LaneVerdict<T>,
	tree: string | Promise<string>,
): Promise<boolean> {
	const verdict = await storedVerdict(
		root,
		lane.name,
		lane.extraInputs,
		lane.keyParts,
		lane.schema,
		await tree,
	);
	return verdict !== undefined && lane.passed(verdict);
}

export function replayLane<T>(
	root: string,
	lane: LaneVerdict<T>,
	run: () => Promise<T>,
): Promise<T> {
	return replayOrRun(
		root,
		lane.name,
		lane.extraInputs,
		lane.keyParts,
		lane.schema,
		run,
	);
}
