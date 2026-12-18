import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { leavePackageSuiteToWorkspaceTests } from "../../../../scripts/lib/package-suite.mts";

leavePackageSuiteToWorkspaceTests("BUDGET_ROUTER_VERIFY_PACKAGE_ROOT");

const root =
	process.env.BUDGET_ROUTER_VERIFY_PACKAGE_ROOT ??
	path.resolve("packages/internal/economics/dispatcher");
const config = fileURLToPath(
	new URL("../models/vitest.config.mts", import.meta.url),
);
const vitest = path.resolve("node_modules/vitest/vitest.mjs");
const args = [
	vitest,
	"run",
	"test/budget-routing.property.test.ts",
	"test/budget-safety.test.ts",
	"test/money-overflow.test.ts",
	"test/ledger-sequence-safety.test.ts",
	"test/ledger-consumption-safety.test.ts",
	"test/budget-category-scope.test.ts",
	"test/budget-estimate-routing.test.ts",
	"test/dispatcher-locale.test.ts",
	"test/dispatcher-byte-identical.test.ts",
	"--root",
	root,
	"--config",
	config,
	"--maxWorkers=1",
	"--no-file-parallelism",
];
const modelResult = spawnSync(
	process.execPath,
	[
		vitest,
		"run",
		"test/dispatch-routing-domain.test.ts",
		"--root",
		path.resolve("packages/internal/providers/iac/alchemy"),
		"--config",
		config,
		"--maxWorkers=1",
		"--no-file-parallelism",
	],
	{ stdio: "inherit" },
);
if (modelResult.error) throw modelResult.error;
if (modelResult.status !== 0) process.exit(modelResult.status ?? 1);
const result = spawnSync(process.execPath, args, { stdio: "inherit" });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
