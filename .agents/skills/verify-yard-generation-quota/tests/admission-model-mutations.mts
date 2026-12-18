import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';
const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-quota-admission-model-'));
const names = ['CheckPresence', 'CheckPolicy', 'CheckQuota', 'CheckReady', 'CheckFinal', 'CheckExecution', 'CheckReserveAck'];
const cases = [
  ['CheckPresence', 'NoQuotaWithoutAuthority'],
  ['CheckPolicy', 'NoQuotaWithoutPolicy'],
  ['CheckQuota', 'NoQuotaAboveLimit'],
  ['CheckReady', 'ReadyHasEvidence'],
  ['CheckFinal', 'NoProviderWithChangedAuthority'],
  ['CheckExecution', 'NoProviderWithoutExecution'],
  ['CheckReserveAck', 'UnknownReservationReported'],
  ['none', 'LegacyNoBudgetWithoutQuota'],
  ['none', 'LegacyUncertainRetainsExposure'],
] as const;
try {
  copyFileSync(fileURLToPath(new URL('../models/YardQuotaAdmission.tla', import.meta.url)), path.join(scratch, 'YardQuotaAdmission.tla'));
  for (const [mutation, invariant] of cases) {
    const constants = names.map(name => `${name} = ${name === mutation ? 'FALSE' : 'TRUE'}`).join('\n');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'YardQuotaAdmission.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected counterexample for ${mutation}/${invariant}`);
    }
    process.stdout.write(`Expected counterexample: ${mutation}/${invariant}\n`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
