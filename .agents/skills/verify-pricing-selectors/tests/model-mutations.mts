import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';
const models=[
  ['PricingSelectors',[['RequireAllPriced','AllPriced'],['OwnPrice','Matches']]],
  ['PricingMeterBinding',[['CheckProduct','BindingSafe'],['CheckMeterKnown','BindingSafe'],['CheckMeterUnique','BindingSafe'],['CheckChargeUnique','BindingSafe']]],
  ['PricingTierCoverage',[['CheckAdjacency','ExactlyOnce']]],
] as const;
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-pricing-selector-model-'));
try {
  for (const [model,cases] of models) {
    copyFileSync(fileURLToPath(new URL(`../models/${model}.tla`,import.meta.url)),path.join(scratch,`${model}.tla`));
    const flags=[...new Set(cases.map(([flag])=>flag))];
    for (const [broken,invariant] of cases) {
      const constants=flags.map((name)=>`${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
      writeFileSync(path.join(scratch,'Mutant.cfg'),`CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
      const result=runModelCheck(['-workers','1','-config','Mutant.cfg',`${model}.tla`],{cwd:scratch});
      if (result.error) throw result.error;
      const output=`${result.stdout}\n${result.stderr}`;
      if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
        process.stderr.write(output);
        throw new Error(`expected ${model}/${broken}/${invariant} counterexample`);
      }
      process.stdout.write(`Expected counterexample: ${model}/${broken}/${invariant}\n`);
    }
  }
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
