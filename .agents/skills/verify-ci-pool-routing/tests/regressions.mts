import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

type Edit = { file: 'route-runner.mts' | 'runner-routing.mts' | 'pool-routing.mts' | 'pick-job.mts' | 'pool-authorization.ts'; find: string; replace: string };
type Regression = { name: string; fix: string; was?: string; bug: string; edits: Edit[] };

const repo = path.resolve('.');
const rowsDir = path.join(import.meta.dirname, 'regressions');
const testsDir = path.join(repo, 'scripts', 'test');
const PREFIX = 'routing-regression.';
const SUFFIX = '.property.test.ts';
const SUPPORT = path.join('support', 'routing-regressions.ts');
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const CI_FILES = ['route-runner.mts', 'runner-routing.mts', 'pool-routing.mts', 'pick-job.mts', 'cache-sync.mts'] as const;

export const REGRESSIONS: Regression[] = readdirSync(rowsDir)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => ({ name: file.slice(0, -'.json'.length), ...JSON.parse(readFileSync(path.join(rowsDir, file), 'utf8')) }));
const propertyFile = (name: string) => `${PREFIX}${name}${SUFFIX}`;
const properties = readdirSync(testsDir)
  .filter((file) => file.startsWith(PREFIX) && file.endsWith(SUFFIX))
  .map((file) => file.slice(PREFIX.length, -SUFFIX.length))
  .sort();

const scratch = path.join(repo, '.cache', 'hobo-pool-routing-regressions');

function copyTree(dir: string, edits: readonly Edit[]) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, 'scripts', 'ci'), { recursive: true });
  mkdirSync(path.join(dir, 'scripts', 'test', 'support'), { recursive: true });
  for (const file of CI_FILES) cpSync(path.join(repo, 'scripts', 'ci', file), path.join(dir, 'scripts', 'ci', file));
  mkdirSync(path.join(dir, 'packages', 'ci', 'core', 'src'), { recursive: true });
  cpSync(path.join(repo, 'packages', 'ci', 'core', 'src', 'pool-authorization.ts'), path.join(dir, 'packages', 'ci', 'core', 'src', 'pool-authorization.ts'));
  for (const file of [SUPPORT, ...properties.map(propertyFile)])
    cpSync(path.join(testsDir, file), path.join(dir, 'scripts', 'test', file));
  for (const edit of edits) {
    const target = edit.file === 'pool-authorization.ts' ? path.join(dir, 'packages', 'ci', 'core', 'src', edit.file) : path.join(dir, 'scripts', 'ci', edit.file);
    const text = readFileSync(target, 'utf8');
    const at = text.indexOf(edit.find);
    if (at === -1 || text.indexOf(edit.find, at + 1) !== -1)
      throw new Error(`mutation anchor must occur exactly once in ${edit.file}: ${JSON.stringify(edit.find)}`);
    writeFileSync(target, text.replace(edit.find, edit.replace));
  }
}

function run(dir: string, names: readonly string[]) {
  const args = ['--disable-warning=ExperimentalWarning', '--import', 'tsx', '--test', '--test-reporter=spec'];
  args.push(...names.map((name) => path.join(dir, 'scripts', 'test', propertyFile(name))));
  return spawnSync(process.execPath, args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

let failed = false;
const fail = (line: string) => {
  failed = true;
  console.log(line);
};
for (const row of REGRESSIONS) {
  if (!NAME.test(row.name)) fail(`FAIL ${row.name}: a regression is named in lower-case kebab-case`);
  if (!properties.includes(row.name)) fail(`FAIL ${row.name}: no scripts/test/${propertyFile(row.name)}`);
  if (!row.fix || !row.bug || !Array.isArray(row.edits) || row.edits.length === 0)
    fail(`FAIL ${row.name}: needs fix, bug and at least one edit`);
}
for (const name of properties)
  if (!REGRESSIONS.some((row) => row.name === name)) fail(`FAIL ${name}: a property without a pre-fix mutation (tests/regressions/${name}.json)`);
try {
  const baseline = path.join(scratch, 'baseline');
  copyTree(baseline, []);
  const clean = run(baseline, properties);
  if (clean.status !== 0 || !/ℹ fail 0/u.test(clean.stdout) || !new RegExp(`ℹ pass ${properties.length}\\b`, 'u').test(clean.stdout))
    fail(`FAIL the regression properties do not all pass on the current code\n${clean.stdout.slice(-4000)}`);
  for (const row of REGRESSIONS.filter((candidate) => properties.includes(candidate.name))) {
    const dir = path.join(scratch, row.name);
    copyTree(dir, row.edits);
    const mutant = run(dir, [row.name]);
    const ran = /ℹ pass 0\b/u.test(mutant.stdout) && /ℹ fail [1-9]/u.test(mutant.stdout);
    if (mutant.status === 0 || !ran) fail(`FAIL ${row.name} (${row.fix}): the property ${ran ? 'still passes' : 'did not run'} with the fix reverted`);
    else console.log(`PASS ${row.name} (${row.fix}): fails with the fix reverted — ${row.bug}`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failed) process.exit(1);
