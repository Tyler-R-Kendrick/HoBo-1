import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-budget-arithmetic-legacy-'));
try {
  for (const [model,constants,invariant] of [
    ['BudgetThresholds','Current = FALSE\nLimit = 4\nMaxEvents = 4','CrossingCorrect'],
    ['NumericWire','Current = FALSE','SafeWire'],
  ]) {
    copyFileSync(fileURLToPath(new URL(`../models/${model}.tla`,import.meta.url)),path.join(scratch,`${model}.tla`));
    writeFileSync(path.join(scratch,'Legacy.cfg'),`CONSTANTS\n${constants}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result=runModelCheck(['-workers','1','-config','Legacy.cfg',`${model}.tla`],{cwd:scratch});
    if (result.error) throw result.error;
    const output=`${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected historical counterexample for ${model}/${invariant} was not produced`);
    }
    process.stdout.write(`Expected historical counterexample: ${model}/${invariant}\n`);
  }
} finally { rmSync(scratch,{recursive:true,force:true}); }
