import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-generation-policy-model-'));
const cases = [
  ['CheckEffect', 'NoUnsupportedPlan'],
  ['CheckEffect', 'NoUnapprovedEffect'],
  ['CheckApproval', 'NoUnapprovedPlan'],
  ['CheckApproval', 'NoUnapprovedEffect'],
] as const;
try {
  copyFileSync(fileURLToPath(new URL('../models/YardGenerationPolicyGate.tla', import.meta.url)), path.join(scratch, 'YardGenerationPolicyGate.tla'));
  for (const [mutation, invariant] of cases) {
    const effect = mutation === 'CheckEffect' ? 'FALSE' : 'TRUE';
    const approval = mutation === 'CheckApproval' ? 'FALSE' : 'TRUE';
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS CheckEffect = ${effect} CheckApproval = ${approval}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'YardGenerationPolicyGate.tla'], { cwd: scratch });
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
