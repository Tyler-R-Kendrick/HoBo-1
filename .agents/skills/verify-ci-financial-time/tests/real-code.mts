import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {leavePackageSuiteToWorkspaceTests} from '../../../../scripts/lib/package-suite.mts';
leavePackageSuiteToWorkspaceTests('CI_TIME_BROKER_ROOT', 'CI_TIME_CI_ROOT', 'CI_TIME_HOSTED_ROOT');
const build=spawnSync('pnpm',['exec','turbo','run','build','--filter=@hobo/ci-gh-actions','--concurrency=2'],{stdio:'inherit'});
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
const config=fileURLToPath(new URL('../models/vitest.config.mts',import.meta.url));
const vitest=path.resolve('node_modules/vitest/vitest.mjs');
const targets: [root: string, ...tests: string[]][]=[
  [process.env.CI_TIME_BROKER_ROOT ?? path.resolve('packages/internal/economics/broker'),'test/hosting-evidence-time.test.ts'],
  [process.env.CI_TIME_CI_ROOT ?? path.resolve('packages/internal/ci/core'),'test/configuration-store.test.ts','test/routing.test.ts','test/native-usage-finality.test.ts','test/budget-routing.property.test.ts'],
  [process.env.CI_TIME_HOSTED_ROOT ?? path.resolve('packages/internal/providers/ci/gh-actions'),'test/hosted-control.test.ts','test/relay.test.ts'],
];
let failed=false;
for (const [root,...tests] of targets) {
  const result=spawnSync(process.execPath,[vitest,'run',...tests,'--root',root,'--config',config,'--maxWorkers=1','--no-file-parallelism'],{stdio:'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) failed=true;
}
if (failed) process.exit(1);
