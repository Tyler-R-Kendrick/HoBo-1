import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';
const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-yard-uncertainty-model-'));
const names = ['CheckReturnQuote', 'CheckStoredQuote', 'CheckDomain', 'CheckAgreement', 'CheckClaimed'];
const cases = [
  ['CheckReturnQuote', 'ReturnedQuoteBound'],
  ['CheckStoredQuote', 'StoredQuoteBound'],
  ['CheckDomain', 'ExecutionDomain'],
  ['CheckAgreement', 'ExecutionsAgree'],
  ['CheckClaimed', 'KnownClaimPreserved'],
] as const;
try {
  copyFileSync(fileURLToPath(new URL('../models/YardUncertaintyBinding.tla', import.meta.url)), path.join(scratch, 'YardUncertaintyBinding.tla'));
  for (const [mutation, invariant] of cases) {
    const constants = names.map(name => `${name} = ${name === mutation ? 'FALSE' : 'TRUE'}`).join('\n');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'YardUncertaintyBinding.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected counterexample for ${mutation}/${invariant}`);
    }
    process.stdout.write(`Expected counterexample: ${mutation}/${invariant}\n`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
