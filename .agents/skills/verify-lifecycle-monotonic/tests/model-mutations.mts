import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const weakened: readonly (readonly [model: string, guard: string, invariant: string])[] = [
  ['RailLifecycle', 'KeepOnRepublish', 'VersionMonotonic'],
  ['RailLifecycle', 'ApproveOnlyDraft', 'VersionMonotonic'],
  ['RailLifecycle', 'RetiredBlocksActivation', 'TerminalAbsorbing'],
  ['RailLifecycle', 'RetiredBlocksDeactivation', 'TerminalAbsorbing'],
  ['RailLifecycle', 'CreateOnce', 'TerminalAbsorbing'],
  ['CaptureDelivery', 'SingleFlight', 'AtMostOnceDelivery'],
  ['CaptureDelivery', 'RecheckBeforeWrite', 'AtMostOnceDelivery'],
  ['CaptureDelivery', 'RecheckAfterWrite', 'TerminalAbsorbing'],
];

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-lifecycle-model-'));
try {
  for (const [model, guard, invariant] of weakened) {
    const models = fileURLToPath(new URL('../models/', import.meta.url));
    copyFileSync(path.join(models, `${model}.tla`), path.join(scratch, `${model}.tla`));
    const config = readFileSync(path.join(models, `${model}.cfg`), 'utf8');
    if (!config.includes(`${guard} = TRUE`)) throw new Error(`${model}.cfg does not enable ${guard}`);
    const constants = config.split('\n').filter((line) => !line.startsWith('INVARIANT')).join('\n').replace(`${guard} = TRUE`, `${guard} = FALSE`);
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `${constants}\nINVARIANT ${invariant}\n`);
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', `${model}.tla`], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) throw new Error(`${model} without ${guard}: expected a ${invariant} counterexample\n${output}`);
    console.log(`Expected counterexample: ${model} without ${guard} / ${invariant}`);
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
