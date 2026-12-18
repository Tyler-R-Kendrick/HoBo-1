import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';
const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-testing-lifecycle-model-'));
const cases = [
  ['TestingHarnessLifecycle', ['PublishFirst', 'FenceRedeploy', 'JoinTeardown'], 'PublishFirst', 'OneInitialStart'],
  ['TestingHarnessLifecycle', ['PublishFirst', 'FenceRedeploy', 'JoinTeardown'], 'FenceRedeploy', 'NoOverlappingStart'],
  ['TestingHarnessLifecycle', ['PublishFirst', 'FenceRedeploy', 'JoinTeardown'], 'JoinTeardown', 'NoEarlyDestroySuccess'],
  ['TestingStartupCleanup', ['CleanupOpened', 'FenceFailedCleanup', 'ProtectRetry'], 'CleanupOpened', 'NoLeakedCleanFailure'],
  ['TestingStartupCleanup', ['CleanupOpened', 'FenceFailedCleanup', 'ProtectRetry'], 'FenceFailedCleanup', 'NoOverlappingListener'],
  ['TestingStartupCleanup', ['CleanupOpened', 'FenceFailedCleanup', 'ProtectRetry'], 'ProtectRetry', 'RetryProtected'],
] as const;
try {
  for (const [model, flags, broken, invariant] of cases) {
    copyFileSync(fileURLToPath(new URL(`../models/${model}.tla`, import.meta.url)), path.join(scratch, `${model}.tla`));
    const constants = flags.map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS ${constants}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', `${model}.tla`], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected ${broken}/${invariant} counterexample`);
    }
    console.log(`Expected counterexample: ${broken}/${invariant}`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
