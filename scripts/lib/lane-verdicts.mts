import {
	Rendered,
	replayOrRun,
	storedVerdict,
	type VerdictSchema,
} from "./check-verdict.mts";
import type {
	DomainBoundaryReport as ScannedDomainReport,
	DomainBoundaryViolation,
} from "./domain-boundaries-scan.mts";
import { BoundaryVerdict } from "./package-boundaries-verdict.mts";

function narrowDomainRule(
	rule: string,
): DomainBoundaryViolation["rule"] | undefined {
	switch (rule) {
		case "domain-no-raw-io":
		case "domain-no-secret-fields":
		case "domain-no-host-layer-import":
		case "domain-verify-required":
		case "domain-story-required":
			return rule;
		default:
			return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const DomainBoundaryReport: VerdictSchema<ScannedDomainReport> = {
	safeParse(value: unknown) {
		if (
			!isRecord(value) ||
			!Array.isArray(value.checkedFiles) ||
			!Array.isArray(value.checkedModels) ||
			!Array.isArray(value.violations)
		)
			return { success: false };
		const checkedFiles = value.checkedFiles;
		const checkedModels = value.checkedModels;
		if (
			!checkedFiles.every((item): item is string => typeof item === "string") ||
			!checkedModels.every((item): item is string => typeof item === "string")
		)
			return { success: false };
		const violations: DomainBoundaryViolation[] = [];
		for (const item of value.violations) {
			if (
				!isRecord(item) ||
				typeof item.file !== "string" ||
				typeof item.rule !== "string" ||
				typeof item.message !== "string"
			)
				return { success: false };
			const rule = narrowDomainRule(item.rule);
			if (rule === undefined) return { success: false };
			violations.push({
				file: item.file,
				rule,
				message: item.message,
			});
		}
		return {
			success: true,
			data: { checkedFiles, checkedModels, violations },
		};
	},
};

export interface LaneVerdict<T> {
	readonly name: string;
	readonly extraInputs: readonly string[];
	readonly keyParts: readonly string[];
	readonly schema: VerdictSchema<T>;
	readonly passed: (verdict: T) => boolean;
	readonly scopePaths?: readonly string[];
}

const TYPESCRIPT = "node_modules/typescript/package.json";

const ORACLES_SCOPE_PATHS = [
	"eslint.oracle.config.mjs",
	"scripts/checks/oracles-lint.mts",
	"scripts/lib/lane-verdicts.mts",
	"packages/internal/ci/core/src",
	"packages/internal/ci/core/test",
	"packages/internal/core/commands/src",
	"packages/internal/core/commands/test",
	"packages/internal/core/control-plane/src",
	"packages/internal/core/control-plane/test",
	"packages/internal/economics/dispatcher/src",
	"packages/internal/economics/dispatcher/test",
] as const;

const DOMAIN_BOUNDARIES_SCOPE_PATHS = [
	"pnpm-workspace.yaml",
	"scripts/checks/domain-boundaries.mts",
	"scripts/lib/domain-boundaries-scan.mts",
	"scripts/lib/lane-verdicts.mts",
	":(glob)packages/**/src/domain/**",
	":(glob)packages/**/test/*.test.ts",
	"packages/internal/providers/iac/alchemy/src/host/ci",
	"packages/internal/providers/iac/alchemy-rivet/src/host",
	"packages/internal/providers/ci/ado/src",
	"packages/internal/providers/ci/cf/src",
	"packages/internal/providers/ci/dagger/src",
] as const;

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
		scopePaths: ORACLES_SCOPE_PATHS,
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
	extraInputs: [],
	keyParts: [],
	schema: DomainBoundaryReport,
	passed: (report) => report.violations.length === 0,
	scopePaths: DOMAIN_BOUNDARIES_SCOPE_PATHS,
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
		lane.scopePaths ? undefined : await tree,
		lane.scopePaths,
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
		lane.scopePaths,
	);
}
