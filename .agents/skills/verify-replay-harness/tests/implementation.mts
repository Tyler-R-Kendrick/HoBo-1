import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { leavePackageSuiteToWorkspaceTests } from '../../../../scripts/lib/package-suite.mts';

leavePackageSuiteToWorkspaceTests('REPLAY_HARNESS_VERIFY_PACKAGE_ROOT');

const root = process.env.REPLAY_HARNESS_VERIFY_PACKAGE_ROOT ?? path.resolve('packages/internal/runtime/core');
const config = fileURLToPath(new URL('../models/vitest.config.mts', import.meta.url));
const vitest = path.resolve('node_modules/vitest/vitest.mjs');
const result = spawnSync(process.execPath, [vitest, 'run', 'test/replay/equivalence-cleanup.test.ts', 'test/replay/equivalence.test.ts', 'test/replay/sequence-vector.test.ts', 'test/replay/target-snapshot.test.ts', 'test/replay/sequence-safety.test.ts', '--root', root, '--config', config, '--maxWorkers=1', '--no-file-parallelism'], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
