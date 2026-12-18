import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-wire-model-'));
const names = ['CheckUnknown', 'CheckAmount', 'CheckParsedAmount', 'CheckParsedResidency', 'CheckIdentity', 'CheckLabels', 'CheckPropertyText', 'CheckCanonical', 'CheckDigest'];
const cases = [
  [['CheckUnknown'], 'NoUnknown'],
  [['CheckAmount', 'CheckParsedAmount'], 'NoNegative'],
  [['CheckIdentity'], 'NoEmptyIdentity'],
  [['CheckLabels'], 'NoDuplicateLabels'],
  [['CheckPropertyText'], 'CanonicalPropertyText'],
  [['CheckParsedResidency'], 'ValidResidency'],
  [['CheckCanonical'], 'Canonical'],
  [['CheckDigest'], 'MatchingDigest'],
] as const;
try {
  copyFileSync(fileURLToPath(new URL('../models/YardRequestWire.tla', import.meta.url)), path.join(scratch, 'YardRequestWire.tla'));
  for (const [mutation, invariant] of cases) {
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${names.map(name => `${name} = ${mutation.some(item => item === name) ? 'FALSE' : 'TRUE'}`).join('\n          ')}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'YardRequestWire.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected counterexample for ${mutation}/${invariant}`);
    }
    process.stdout.write(`Expected counterexample: ${mutation}/${invariant}\n`);
  }
  writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${names.map(name => `${name} = ${name === 'CheckAmount' ? 'FALSE' : 'TRUE'}`).join('\n          ')}\nSPECIFICATION Spec\nINVARIANT NoNegative\n`);
  const redundant = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'YardRequestWire.tla'], { cwd: scratch });
  if (redundant.error) throw redundant.error;
  if (redundant.status !== 0 || !redundant.stdout.includes('No error has been found')) throw new Error(`expected parser guard to reject negative amounts: ${redundant.stdout}\n${redundant.stderr}`);
  process.stdout.write('Parser guard independently rejects negative amounts\n');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
