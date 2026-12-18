import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { run } from 'node:test';

type Edit = { file: 'route-runner.mts' | 'runner-routing.mts' | 'pool-routing.mts' | 'pick-job.mts' | 'pool-authorization.ts'; find: string; replace: string };
type Regression = { name: string; fix: string; was?: string; bug: string; edits: Edit[] };

const repo = path.resolve('.');
const rowsDir = path.join(import.meta.dirname, 'regressions');
const testsDir = path.join(repo, 'scripts', 'test');
const PREFIX = 'routing-regression.';
const SUFFIX = '.property.test.ts';
const SUPPORT = path.join('support', 'routing-regressions.ts');
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const CI_FILES = ['route-runner.mts', 'runner-routing.mts', 'pool-routing.mts', 'pick-job.mts'] as const;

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
  mkdirSync(path.join(dir, 'packages', 'internal', 'ci', 'core', 'src'), { recursive: true });
  cpSync(path.join(repo, 'packages', 'internal', 'ci', 'core', 'src', 'pool-authorization.ts'), path.join(dir, 'packages', 'internal', 'ci', 'core', 'src', 'pool-authorization.ts'));
  for (const file of [SUPPORT, ...properties.map(propertyFile)])
    cpSync(path.join(testsDir, file), path.join(dir, 'scripts', 'test', file));
  for (const edit of edits) {
    const target = edit.file === 'pool-authorization.ts' ? path.join(dir, 'packages', 'internal', 'ci', 'core', 'src', edit.file) : path.join(dir, 'scripts', 'ci', edit.file);
    const text = readFileSync(target, 'utf8');
    const at = text.indexOf(edit.find);
    if (at === -1 || text.indexOf(edit.find, at + 1) !== -1)
      throw new Error(`mutation anchor must occur exactly once in ${edit.file}: ${JSON.stringify(edit.find)}`);
    writeFileSync(target, text.replace(edit.find, edit.replace));
  }
}

type Tally = { pass: number; fail: number; errors: string[] };

async function runAll(files: readonly string[]) {
  const tallies = new Map<string, Tally>(files.map((file) => [file, { pass: 0, fail: 0, errors: [] }]));
  for await (const event of run({ files: [...files], isolation: 'none', concurrency: false })) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    if ((event.data.details as { type?: string }).type === 'suite') continue;
    const tally = event.data.file === undefined ? undefined : tallies.get(event.data.file);
    if (!tally) continue;
    if (event.type === 'test:pass') tally.pass++;
    else {
      tally.fail++;
      tally.errors.push(`${event.data.name}: ${String((event.data.details as { error?: unknown }).error)}`);
    }
  }
  return tallies;
}

let failed = false;
const fail = (line: string) => {
  failed = true;
  console.log(line);
};
for (const row of REGRESSIONS) {
  if (!NAME.test(row.name)) fail(`FAIL ${row.name}: a regression is named in lower-case kebab-case`);
  if (!properties.includes(row.name)) fail(`FAIL ${row.name}: no ${path.join(testsDir, propertyFile(row.name))}`);
  if (!row.fix || !row.bug || !Array.isArray(row.edits) || row.edits.length === 0)
    fail(`FAIL ${row.name}: needs fix, bug and at least one edit`);
}
for (const name of properties)
  if (!REGRESSIONS.some((row) => row.name === name)) fail(`FAIL ${name}: a property without a pre-fix mutation (tests/regressions/${name}.json)`);
try {
  const baseline = path.join(scratch, 'baseline');
  copyTree(baseline, []);
  const cleanFiles = properties.map((name) => path.join(baseline, 'scripts', 'test', propertyFile(name)));
  const rows = REGRESSIONS.filter((candidate) => properties.includes(candidate.name));
  const mutantFile = (row: Regression) => path.join(scratch, row.name, 'scripts', 'test', propertyFile(row.name));
  for (const row of rows) copyTree(path.join(scratch, row.name), row.edits);
  const tallies = await runAll([...cleanFiles, ...rows.map(mutantFile)]);
  const broken = cleanFiles.filter((file) => tallies.get(file)?.fail !== 0 || tallies.get(file)?.pass === 0);
  if (broken.length > 0)
    fail(`FAIL the regression properties do not all pass on the current code\n${broken.map((file) => `${path.basename(file)}: ${tallies.get(file)?.errors.join('\n') || 'no test ran'}`).join('\n')}`);
  for (const row of rows) {
    const tally = tallies.get(mutantFile(row));
    const ran = tally !== undefined && tally.pass === 0 && tally.fail > 0;
    if (!ran) fail(`FAIL ${row.name} (${row.fix}): the property ${tally !== undefined && tally.pass > 0 ? 'still passes' : 'did not run'} with the fix reverted`);
    else console.log(`PASS ${row.name} (${row.fix}): fails with the fix reverted — ${row.bug}`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failed) process.exit(1);
