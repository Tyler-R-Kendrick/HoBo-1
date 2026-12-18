import {copyFileSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runModelCheck} from '../../../../scripts/lib/model-check.mts';
const scratch=mkdtempSync(path.join(os.tmpdir(),'hobo-yard-funded-model-'));
const cases=[
 ['YardFundedAdmission',['CheckSelection','CheckGateQuote','CheckGateContext','CheckHoldQuote','CheckHoldContext','CheckFreshness','CheckFinal','KeepHold'],[
  ['CheckSelection','SelectedWork'],['CheckGateQuote','QuoteBeforeHold'],['CheckGateContext','ContextBeforeHold'],['CheckHoldQuote','QuoteAfterHold'],['CheckHoldContext','ContextAfterHold'],['CheckFreshness','FreshAtReceipt'],['CheckFinal','FinalContext'],['KeepHold','HoldRetained']]],
 ['YardQuotedWork',['CheckWork','CheckClaimPlan','CheckEffectPlan','CheckFinalWork','MarkUncertain','ReportFailure'],[
  ['CheckWork','FundedWork'],['CheckClaimPlan','PlanAtClaim'],['CheckEffectPlan','PlanAtEffect'],['CheckFinalWork','CurrentAtReceipt'],['MarkUncertain','ChangedWorkReconciled'],['ReportFailure','ChangedWorkReconciled']]],
 ['YardPolicyQuote',['CheckId','CheckDigest'],[
  ['CheckId','BoundId'],['CheckDigest','BoundQuote']]],
 ['YardFundedGeneration',['RequireFunding','RequireCurrent','MarkUncertain','ReportFailure','KeepHold'],[
  ['RequireFunding','ProvisionFunded'],['RequireCurrent','ProvisionCurrent'],['MarkUncertain','ReconcileAfterEffect'],['ReportFailure','ReconcileAfterEffect'],['KeepHold','ReconcileAfterEffect']]],
] as const;
try {
 for(const [model,names,mutations] of cases){
  copyFileSync(fileURLToPath(new URL(`../models/${model}.tla`,import.meta.url)),path.join(scratch,`${model}.tla`));
  for(const [mutation,invariant] of mutations){
   writeFileSync(path.join(scratch,'Mutant.cfg'),`CONSTANTS ${names.map(name=>`${name} = ${name===mutation?'FALSE':'TRUE'}`).join('\n          ')}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
   const result=runModelCheck(['-workers','1','-config','Mutant.cfg',`${model}.tla`],{cwd:scratch});
   if(result.error) throw result.error;const output=`${result.stdout}\n${result.stderr}`;
   if(result.status===0 || !output.includes(`Invariant ${invariant} is violated`)){process.stderr.write(output);throw new Error(`expected ${model}/${mutation}/${invariant} counterexample`);}
   process.stdout.write(`Expected counterexample: ${model}/${mutation}/${invariant}\n`);
  }
 }
} finally {rmSync(scratch,{recursive:true,force:true});}
