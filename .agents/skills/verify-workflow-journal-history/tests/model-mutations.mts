import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-journal-history-model-'));
const flags = ['CheckSequence', 'CheckType', 'CheckFirst', 'CheckUnique', 'CheckTerminal', 'CheckKnown'];
try {
  copyFileSync(fileURLToPath(new URL('../models/WorkflowJournalHistory.tla', import.meta.url)), path.join(scratch, 'WorkflowJournalHistory.tla'));
  for (const broken of flags) {
    const constants = flags.map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT SafeUse\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'WorkflowJournalHistory.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes('Invariant SafeUse is violated')) {
      process.stderr.write(output);
      throw new Error(`expected ${broken} counterexample`);
    }
    process.stdout.write(`Expected counterexample: ${broken}\n`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
