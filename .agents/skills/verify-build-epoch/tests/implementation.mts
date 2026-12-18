import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { leavePackageSuiteToWorkspaceTests } from '../../../../scripts/lib/package-suite.mts';
leavePackageSuiteToWorkspaceTests('BUILD_EPOCH_COMPONENT_ROOT', 'BUILD_EPOCH_CLI_ROOT');
const vitest = path.resolve('node_modules/vitest/vitest.mjs');
const checks: [root: string, test: string, config: string][] = [
  [process.env.BUILD_EPOCH_COMPONENT_ROOT ?? path.resolve('packages/internal/runtime/componentize'), 'test/source-date-epoch.test.ts', '../models/component-vitest.config.mts'],
  [process.env.BUILD_EPOCH_CLI_ROOT ?? path.resolve('packages/internal/core/app-build'), 'test/container-build.test.ts', '../models/cli-vitest.config.mts'],
];
for (const [root, test, config] of checks) {
  const result = spawnSync(process.execPath, [vitest, 'run', test, '--root', root, '--config', fileURLToPath(new URL(config, import.meta.url)), '--maxWorkers=1', '--no-file-parallelism'], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
