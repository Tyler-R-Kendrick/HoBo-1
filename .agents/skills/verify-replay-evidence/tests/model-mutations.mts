import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-replay-evidence-model-'));
try {
  copyFileSync(fileURLToPath(new URL('../models/ReplayEvidence.tla', import.meta.url)), path.join(scratch, 'ReplayEvidence.tla'));
  for (const broken of ['Detach', 'FreezeVector', 'FreezeEntry', 'FreezeReport']) {
    const constants = ['Detach', 'FreezeVector', 'FreezeEntry', 'FreezeReport'].map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT EvidencePreserved\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'ReplayEvidence.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes('Invariant EvidencePreserved is violated')) {
      process.stderr.write(output);
      throw new Error(`expected ReplayEvidence/${broken} counterexample`);
    }
    process.stdout.write(`Expected counterexample: ReplayEvidence/${broken}/EvidencePreserved\n`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
