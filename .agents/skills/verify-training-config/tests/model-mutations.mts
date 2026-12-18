import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';
const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-training-config-model-'));
try {
  copyFileSync(fileURLToPath(new URL('../models/TrainingConfig.tla', import.meta.url)), path.join(scratch, 'TrainingConfig.tla'));
  for (const broken of ['ValidateInteger', 'ValidateLower', 'ValidateUpper']) {
    const flags = ['ValidateInteger', 'ValidateLower', 'ValidateUpper'].map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${flags}\nSPECIFICATION Spec\nINVARIANT AdmittedInRange\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'TrainingConfig.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes('Invariant AdmittedInRange is violated')) {
      process.stderr.write(output);
      throw new Error(`expected ${broken}/AdmittedInRange counterexample`);
    }
    process.stdout.write(`Expected counterexample: ${broken}/AdmittedInRange\n`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
