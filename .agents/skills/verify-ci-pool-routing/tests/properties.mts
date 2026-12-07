import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
const regressions = readdirSync('scripts/test').filter((file) => file.startsWith('routing-regression.') && file.endsWith('.property.test.ts')).sort().map((file) => `scripts/test/${file}`);
const files = ['scripts/test/pool-routing.property.test.ts', ...regressions, 'scripts/test/equal-capacity-routing.test.ts'];
const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', '--test', '--experimental-test-isolation=none', ...files.map((file) => path.resolve(file))], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
