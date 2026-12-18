import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';
const model=fileURLToPath(new URL('../models/PricingSelectors.tla',import.meta.url));
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-pricing-legacy-'));
try {
  copyFileSync(model,path.join(scratch,'PricingSelectors.tla'));
  writeFileSync(path.join(scratch,'Legacy.cfg'),'CONSTANTS RequireAllPriced = TRUE\n          OwnPrice = TRUE\nSPECIFICATION Spec\nINVARIANT AllMatches\n');
  const result=runModelCheck(['-workers','1','-config','Legacy.cfg','PricingSelectors.tla'],{cwd:scratch});
  if (result.error) throw result.error;
  const output=`${result.stdout}\n${result.stderr}`;
  if (result.status === 0 || !output.includes('Invariant AllMatches is violated')) {
    process.stderr.write(output);
    throw new Error('expected legacy pricing counterexample was not produced');
  }
  process.stdout.write('Expected counterexample: historical workload selection can underprice or omit work\n');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
