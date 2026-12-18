import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-admission-model-'));
try {
  copyFileSync(fileURLToPath(new URL('../models/BrokerQuoteAdmission.tla',import.meta.url)),path.join(scratch,'BrokerQuoteAdmission.tla'));
  for (const [mutation,invariant] of [
    ['RecheckAfterHold','ResolvedFreshAtCheck'],['RequireHold','ResolvedHasHold'],
    ['BindBound','ResolvedBound'],['CheckEnvironment','ResolvedEnvironment'],['CheckCatalog','ResolvedCatalog'],
  ]) {
    const names=['RecheckAfterHold','RequireHold','BindBound','CheckEnvironment','CheckCatalog'];
    writeFileSync(path.join(scratch,'Mutant.cfg'),`CONSTANTS ${names.map(name=>`${name} = ${name === mutation ? 'FALSE' : 'TRUE'}`).join('\n          ')}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result=runModelCheck(['-workers','1','-config','Mutant.cfg','BrokerQuoteAdmission.tla'],{cwd:scratch});
    if (result.error) throw result.error;
    const output=`${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected ${mutation}/${invariant} counterexample`);
    }
    process.stdout.write(`Expected admission counterexample: ${mutation}/${invariant}\n`);
  }
} finally { rmSync(scratch,{recursive:true,force:true}); }
