import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';
const model=fileURLToPath(new URL('../models/PricingSourceIdentity.tla',import.meta.url));
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-pricing-legacy-'));
try {
  copyFileSync(model,path.join(scratch,'PricingSourceIdentity.tla'));
  writeFileSync(path.join(scratch,'Legacy.cfg'),'CONSTANTS CheckOwned = TRUE\n          CheckUnique = TRUE\n          CheckPresent = TRUE\n          CheckAccount = TRUE\nSPECIFICATION Spec\nINVARIANT AllSourceSafe\n');
  const result=runModelCheck(['-workers','1','-config','Legacy.cfg','PricingSourceIdentity.tla'],{cwd:scratch});
  if (result.error) throw result.error;
  const output=`${result.stdout}\n${result.stderr}`;
  if (result.status === 0 || !output.includes('Invariant AllSourceSafe is violated')) {
    process.stderr.write(output);
    throw new Error('expected legacy pricing counterexample was not produced');
  }
  process.stdout.write('Expected counterexample: historical pricing accepts unsafe financial sources\n');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
