import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {leavePackageSuiteToWorkspaceTests} from '../../../../scripts/lib/package-suite.mts';
import { ensureFormalBuild } from "../../../../scripts/lib/ensure-formal-build.mts";
leavePackageSuiteToWorkspaceTests('BUDGET_ARITHMETIC_BROKER_ROOT', 'BUDGET_ARITHMETIC_CI_ROOT');
ensureFormalBuild("@hobo/ci-core");
const config=fileURLToPath(new URL('../models/vitest.config.mts',import.meta.url));
const vitest=path.resolve('node_modules/vitest/vitest.mjs');
const targets: [root: string, test: string][]=[
  [process.env.BUDGET_ARITHMETIC_BROKER_ROOT ?? path.resolve('packages/internal/economics/broker'),'test/budget-signal-arithmetic.test.ts'],
  [process.env.BUDGET_ARITHMETIC_CI_ROOT ?? path.resolve('packages/internal/ci/core'),'test/budget-signal-policy.test.ts'],
];
let failed=false;
for (const [root,test] of targets) {
  const result=spawnSync(process.execPath,[vitest,'run',test,'--root',root,'--config',config,'--maxWorkers=1','--no-file-parallelism'],{stdio:'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) failed=true;
}
if (failed) process.exit(1);
