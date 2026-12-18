import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';
const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-workflow-id-model-'));
try {
  copyFileSync(fileURLToPath(new URL('../models/WorkflowRunIdentity.tla', import.meta.url)), path.join(scratch,'WorkflowRunIdentity.tla'));
  for (const name of ['CheckInput','CheckCollision']) {
    writeFileSync(path.join(scratch,'Mutant.cfg'), `CONSTANTS CheckInput = ${name === 'CheckInput' ? 'FALSE' : 'TRUE'}\n          CheckCollision = ${name === 'CheckCollision' ? 'FALSE' : 'TRUE'}\nSPECIFICATION Spec\nINVARIANT NoAliasedEffect\n`);
    const result = runModelCheck(['-workers','1','-config','Mutant.cfg','WorkflowRunIdentity.tla'],{cwd:scratch});
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes('Invariant NoAliasedEffect is violated')) {
      process.stderr.write(output);
      throw new Error(`expected WorkflowRunIdentity/${name} counterexample`);
    }
    process.stdout.write(`Expected counterexample: WorkflowRunIdentity/${name}/NoAliasedEffect\n`);
  }
} finally { rmSync(scratch,{recursive:true,force:true}); }
