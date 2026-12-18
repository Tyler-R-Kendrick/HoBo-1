import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-request-model-'));
const names = ['CheckEstimate', 'CheckSelection', 'CheckYard', 'CheckBindle', 'CheckCamp'];
const cases = [
  ['CheckEstimate', 'ValidEstimate'], ['CheckSelection', 'ValidMode'],
  ['CheckYard', 'ValidYard'], ['CheckBindle', 'ValidBindle'], ['CheckCamp', 'ValidCamp'],
];
try {
  copyFileSync(fileURLToPath(new URL('../models/YardRequestValidation.tla', import.meta.url)), path.join(scratch, 'YardRequestValidation.tla'));
  for (const [mutation, invariant] of cases) {
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${names.map(name => `${name} = ${name === mutation ? 'FALSE' : 'TRUE'}`).join('\n          ')}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'YardRequestValidation.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected counterexample for ${mutation}/${invariant}`);
    }
    process.stdout.write(`Expected counterexample: ${mutation}/${invariant}\n`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
