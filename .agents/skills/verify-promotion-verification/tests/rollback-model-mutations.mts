import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';

const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-rollback-model-'));
const cases=[
  ['RollbackExecutionFence', ['CheckUnique','CheckStored','CheckAck','CheckLegacy'], [
    ['CheckUnique','AtMostOneEffect'], ['CheckStored','StoredClaimBeforeEffect'],
    ['CheckAck','MatchingAckBeforeEffect'], ['CheckLegacy','NoUnfinishedLegacyEffect'],
  ]],
  ['RollbackRequestSnapshot', ['CheckSnapshot'], [
    ['CheckSnapshot','EffectMatchesAuthorization'],
  ]],
  ['PromotionVerificationReuse',
    ['CheckIdentity','CheckPolicy','CheckObservation','CheckFreshness','CheckHook','CheckPass'],
    [
      ['CheckIdentity','ReuseRequiresPassingCurrentEvidence'],
      ['CheckPolicy','ReuseRequiresPassingCurrentEvidence'],
      ['CheckObservation','ReuseRequiresPassingCurrentEvidence'],
      ['CheckFreshness','ReuseRequiresPassingCurrentEvidence'],
      ['CheckHook','ReuseRequiresPassingCurrentEvidence'],
      ['CheckPass','ReuseRequiresPassingCurrentEvidence'],
    ],
  ],
] as const;
try {
  for(const [model,names,mutations] of cases) {
    copyFileSync(fileURLToPath(new URL(`../models/${model}.tla`,import.meta.url)),path.join(scratch,`${model}.tla`));
    for(const [mutation,invariant] of mutations) {
      const workers=model === 'RollbackExecutionFence' ? 'Workers = {"first", "retry"}\n          ' : '';
      writeFileSync(path.join(scratch,'Mutant.cfg'),`CONSTANTS ${workers}${names.map(name=>`${name} = ${name === mutation ? 'FALSE' : 'TRUE'}`).join('\n          ')}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
      const result=runModelCheck(['-workers','1','-config','Mutant.cfg',`${model}.tla`],{cwd:scratch});
      if(result.error) throw result.error;
      const output=`${result.stdout}\n${result.stderr}`;
      if(result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
        process.stderr.write(output);
        throw new Error(`expected ${model}/${mutation}/${invariant} counterexample`);
      }
      process.stdout.write(`Expected counterexample: ${model}/${mutation}/${invariant}\n`);
    }
  }
} finally {rmSync(scratch,{recursive:true,force:true});}
