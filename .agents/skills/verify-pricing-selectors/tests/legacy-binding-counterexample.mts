import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';
const model=fileURLToPath(new URL('../models/PricingMeterBinding.tla',import.meta.url));
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-pricing-legacy-'));
try {
  copyFileSync(model,path.join(scratch,'PricingMeterBinding.tla'));
  writeFileSync(path.join(scratch,'Legacy.cfg'),'CONSTANTS CheckProduct = TRUE\n          CheckMeterKnown = TRUE\n          CheckMeterUnique = TRUE\n          CheckChargeUnique = TRUE\nSPECIFICATION Spec\nINVARIANT AllBindingSafe\n');
  const result=runModelCheck(['-workers','1','-config','Legacy.cfg','PricingMeterBinding.tla'],{cwd:scratch});
  if (result.error) throw result.error;
  const output=`${result.stdout}\n${result.stderr}`;
  if (result.status === 0 || !output.includes('Invariant AllBindingSafe is violated')) {
    process.stderr.write(output);
    throw new Error('expected legacy pricing counterexample was not produced');
  }
  process.stdout.write('Expected counterexample: historical workload and meter bindings can be invalid\n');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
