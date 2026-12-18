import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-camp-constraints-model-'));
const models = [
  ['CampConstraintAdmission', ['CheckQuote', 'CheckDeploy'], [['CheckQuote', 'NoUnsupportedQuote'], ['CheckDeploy', 'NoUnsupportedAuthorization']]],
  ['YardNestedCamp', ['CheckMatch', 'CheckSubset', 'CheckPlan', 'CheckSaga'], [['CheckMatch', 'NoUnsupportedDirect'], ['CheckSubset', 'NoUnsupportedDirect'], ['CheckPlan', 'NoUnsupportedDirect'], ['CheckSaga', 'NoUnsupportedDirect']]],
] as const;
try {
  for (const [model, names, cases] of models) {
    copyFileSync(fileURLToPath(new URL(`../models/${model}.tla`, import.meta.url)), path.join(scratch, `${model}.tla`));
    for (const [mutation, invariant] of cases) {
      const constants = names.map(name => `${name} = ${name === mutation ? 'FALSE' : 'TRUE'}`).join('\n');
      writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
      const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', `${model}.tla`], { cwd: scratch });
      if (result.error) throw result.error;
      const output = `${result.stdout}\n${result.stderr}`;
      if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
        process.stderr.write(output);
        throw new Error(`expected counterexample for ${model}/${mutation}/${invariant}`);
      }
      process.stdout.write(`Expected counterexample: ${model}/${mutation}/${invariant}\n`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
