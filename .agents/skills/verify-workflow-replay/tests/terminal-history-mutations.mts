import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-workflow-terminal-model-'));
try {
  copyFileSync(fileURLToPath(new URL('../models/WorkflowTerminalHistory.tla', import.meta.url)), path.join(scratch, 'WorkflowTerminalHistory.tla'));
  writeFileSync(path.join(scratch, 'Mutant.cfg'), 'CONSTANT RejectDuplicates = FALSE\nSPECIFICATION Spec\nINVARIANT DuplicateHistoryRefused\n');
  const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'WorkflowTerminalHistory.tla'], { cwd: scratch });
  if (result.error) throw result.error;
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.status === 0 || !output.includes('Invariant DuplicateHistoryRefused is violated')) throw new Error(`expected DuplicateHistoryRefused counterexample\n${output}`);
  console.log('Expected counterexample: WorkflowTerminalHistory/DuplicateHistoryRefused');
} finally { rmSync(scratch, { recursive: true, force: true }); }
