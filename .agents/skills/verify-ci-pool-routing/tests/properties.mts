import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import path from 'node:path';
const regressions = globSync('scripts/test/routing-regression.*.property.test.ts').sort();
const files = ['scripts/test/pool-routing.property.test.ts', ...regressions, 'scripts/test/equal-capacity-routing.test.ts'];
const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', path.resolve('scripts/lib/ts-loader.mts'), '--test', '--experimental-test-isolation=none', ...files.map((file) => path.resolve(file))], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
