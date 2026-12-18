import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';
const model=fileURLToPath(new URL('../models/PricingLatestTie.tla',import.meta.url));
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-pricing-time-'));
try {
  copyFileSync(model,path.join(scratch,'PricingLatestTie.tla'));
  writeFileSync(path.join(scratch,'Legacy.cfg'),'CONSTANTS RejectConflict = TRUE\nSPECIFICATION Spec\nINVARIANT AllStable\n');
  const result=runModelCheck(['-workers','1','-config','Legacy.cfg','PricingLatestTie.tla'],{cwd:scratch});
  if (result.error) throw result.error;
  const output=`${result.stdout}\n${result.stderr}`;
  if (result.status === 0 || !output.includes('Invariant AllStable is violated')) {
    process.stderr.write(output);
    throw new Error('expected legacy time counterexample was not produced');
  }
  process.stdout.write('Expected counterexample: legacy latest measurements can depend on input order\n');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
