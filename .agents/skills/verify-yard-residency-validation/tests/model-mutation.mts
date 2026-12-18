import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-residency-model-'));
try {
  const cases = [
    ['YardResidency', 'EarlyExplicit = TRUE', 'ValidResidency'],
  ];
  for (const [model, constant, invariant] of cases) {
    copyFileSync(fileURLToPath(new URL(`../models/${model}.tla`, import.meta.url)), path.join(scratch, `${model}.tla`));
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constant}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', `${model}.tla`], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected counterexample for ${model}/${invariant}`);
    }
    process.stdout.write(`Expected counterexample: ${model}/${invariant}\n`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
