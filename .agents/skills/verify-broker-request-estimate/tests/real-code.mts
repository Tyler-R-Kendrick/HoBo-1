import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {leavePackageSuiteToWorkspaceTests} from '../../../../scripts/lib/package-suite.mts';
import { ensureFormalBuild } from "../../../../scripts/lib/ensure-formal-build.mts";
leavePackageSuiteToWorkspaceTests('BROKER_REQUEST_VERIFY_PACKAGE_ROOT', 'HOBO_REQUEST_VERIFY_PACKAGE_ROOT');
ensureFormalBuild("@hobo/cli");
const vitest=path.resolve('node_modules/vitest/vitest.mjs');
const config=fileURLToPath(new URL('../models/vitest.config.mts',import.meta.url));
const cases: [root: string, test: string][]=[
  [process.env.BROKER_REQUEST_VERIFY_PACKAGE_ROOT ?? path.resolve('packages/internal/economics/broker'),'test/request-estimate-presence.test.ts'],
  [process.env.BROKER_REQUEST_VERIFY_PACKAGE_ROOT ?? path.resolve('packages/internal/economics/broker'),'test/local-host.test.ts'],
  [process.env.HOBO_REQUEST_VERIFY_PACKAGE_ROOT ?? path.resolve('apps/cli'),'test/broker-command.test.ts'],
];
for (const [root,test] of cases) {
  const result=spawnSync(process.execPath,[vitest,'run',test,'--root',root,'--config',config,'--maxWorkers=1','--no-file-parallelism'],{stdio:'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode=result.status ?? 1;
}
