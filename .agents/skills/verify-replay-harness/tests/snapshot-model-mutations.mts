import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-replay-snapshot-model-'));
const cases = [
  ['ReplayTargetSnapshot', 'CaptureHidden', 'OwnTargetIncluded'],
  ['ReplayTargetSnapshot', 'UseSnapshot', 'ReportMatchesSelection'],
  ['ReplayEventSnapshot', 'SnapshotEvents', 'FoldsMatch'],
  ['ReplayEventSnapshot', 'SnapshotReadSet', 'ReadSetMatches'],
] as const;
try {
  for (const model of ['ReplayTargetSnapshot', 'ReplayEventSnapshot']) {
    copyFileSync(fileURLToPath(new URL(`../models/${model}.tla`, import.meta.url)), path.join(scratch, `${model}.tla`));
  }
  for (const [model, broken, invariant] of cases) {
    const names = model === 'ReplayTargetSnapshot' ? ['CaptureHidden', 'UseSnapshot'] : ['SnapshotEvents', 'SnapshotReadSet'];
    const constants = names.map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', `${model}.tla`], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected ${model}/${broken}/${invariant} counterexample`);
    }
    process.stdout.write(`Expected counterexample: ${model}/${broken}/${invariant}\n`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
