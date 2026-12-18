import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { leavePackageSuiteToWorkspaceTests } from '../../../../scripts/lib/package-suite.mts';
leavePackageSuiteToWorkspaceTests('LIFECYCLE_STATIONS_PACKAGE_ROOT', 'LIFECYCLE_MCP_PACKAGE_ROOT');
const vitest = path.resolve('node_modules/vitest/vitest.mjs');
const suites = [
  [process.env.LIFECYCLE_STATIONS_PACKAGE_ROOT ?? path.resolve('packages/internal/core/stations'), 'test/rail-lifecycle.model.test.ts'],
  [process.env.LIFECYCLE_MCP_PACKAGE_ROOT ?? path.resolve('apps/mcp'), 'test/secret-capture.model.test.ts'],
] as const;
for (const [root, file] of suites) {
  const result = spawnSync(process.execPath, [vitest, 'run', file, '--root', root, '--config', path.resolve('vitest.config.ts'), '--maxWorkers=1', '--no-file-parallelism'], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
