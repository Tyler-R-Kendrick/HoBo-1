import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';
const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-status-incident-model-'));
try {
  copyFileSync(fileURLToPath(new URL('../models/StatusIncident.tla', import.meta.url)), path.join(scratch, 'StatusIncident.tla'));
  for (const [broken, invariant] of [['KeepMarker', 'PendingRecorded'], ['RestoreImpact', 'ImpactMatches'], ['KeepLifecycle', 'LifecycleMatches'], ['KeepFirstOpen', 'ImpactMatches'], ['MergeFirstState', 'LifecycleMatches']]) {
    const flags = ['KeepMarker', 'RestoreImpact', 'KeepLifecycle', 'KeepFirstOpen', 'MergeFirstState'].map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${flags}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'StatusIncident.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected ${broken}/${invariant} counterexample`);
    }
    process.stdout.write(`Expected counterexample: ${broken}/${invariant}\n`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
