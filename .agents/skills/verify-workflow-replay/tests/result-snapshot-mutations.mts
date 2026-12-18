import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-workflow-result-model-'));
const cases = [
  ['CheckValid', 'NoInvalidCompletion'],
  ['SnapshotRecord', 'RecordedFromCapture'],
  ['SnapshotReturn', 'ReturnMatchesRecord'],
] as const;
try {
  copyFileSync(fileURLToPath(new URL('../models/WorkflowResultSnapshot.tla', import.meta.url)), path.join(scratch, 'WorkflowResultSnapshot.tla'));
  for (const [broken, invariant] of cases) {
    const flags = ['CheckValid', 'SnapshotRecord', 'SnapshotReturn'].map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${flags}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'WorkflowResultSnapshot.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) throw new Error(`${broken}: expected ${invariant} counterexample\n${output}`);
    console.log(`Expected counterexample: ${broken}/${invariant}`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
