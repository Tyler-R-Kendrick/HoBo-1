import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-replay-cleanup-model-'));
const cases = [
  ['CleanupOnSetupFailure', 'ClockRestored'],
  ['TryClockAfterFailure', 'ClockRestored'],
  ['UseDescriptors', 'ClockRestored'],
  ['UseDescriptors', 'RandomRestored'],
] as const;
try {
  copyFileSync(fileURLToPath(new URL('../models/ReplayHarnessCleanup.tla', import.meta.url)), path.join(scratch, 'ReplayHarnessCleanup.tla'));
  for (const [broken, invariant] of cases) {
    const names = ['CleanupOnSetupFailure', 'TryClockAfterFailure', 'UseDescriptors'];
    const constants = names.map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'ReplayHarnessCleanup.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected ReplayHarnessCleanup/${broken}/${invariant} counterexample`);
    }
    process.stdout.write(`Expected counterexample: ReplayHarnessCleanup/${broken}/${invariant}\n`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
