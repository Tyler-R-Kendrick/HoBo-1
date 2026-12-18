import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';
const model=fileURLToPath(new URL('../models/PricingTime.tla',import.meta.url));
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-pricing-time-'));
try {
  copyFileSync(model,path.join(scratch,'PricingTime.tla'));
  writeFileSync(path.join(scratch,'Legacy.cfg'),'CONSTANTS CheckCoverage = TRUE\n          OrderByInstant = TRUE\nSPECIFICATION Spec\nINVARIANT AllCoverageSafe\n');
  const result=runModelCheck(['-workers','1','-config','Legacy.cfg','PricingTime.tla'],{cwd:scratch});
  if (result.error) throw result.error;
  const output=`${result.stdout}\n${result.stderr}`;
  if (result.status === 0 || !output.includes('Invariant AllCoverageSafe is violated')) {
    process.stderr.write(output);
    throw new Error('expected legacy time counterexample was not produced');
  }
  process.stdout.write('Expected counterexample: legacy time validation can accept invalid coverage\n');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
