import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';
const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-component-failure-model-'));
const models = [
  ['ComponentSink', ['PoisonOnFailure', 'GuardEntry', 'GuardReentrant', 'PropagateFailure', 'DetectAsync'], ['NoEffectAfterFailure', 'NoEffectAfterFailure', 'NoReentrantEffect', 'NoExtraTrap', 'NoAsyncAcceptance']],
  ['ComponentCalls', ['GuardBusy', 'ReleaseOnSettle'], ['NoTeardownDuringCall', 'ReleasedAfterSettle']],
] as const;
try {
  for (const [model, flags, invariants] of models) {
    copyFileSync(fileURLToPath(new URL(`../models/${model}.tla`, import.meta.url)), path.join(scratch, `${model}.tla`));
    for (const [index, broken] of flags.entries()) {
      const constants = flags.map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
      const invariant = invariants[index];
      writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
      const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', `${model}.tla`], { cwd: scratch });
      if (result.error) throw result.error;
      const output = `${result.stdout}\n${result.stderr}`;
      if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
        process.stderr.write(output);
        throw new Error(`expected ${model}/${broken}/${invariant} counterexample`);
      }
      process.stdout.write(`Expected counterexample: ${model}/${broken}/${invariant}\n`);
    }
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
