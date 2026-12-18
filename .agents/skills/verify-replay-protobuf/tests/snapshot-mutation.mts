import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-replay-proto-snapshot-'));
try {
  copyFileSync(fileURLToPath(new URL('../models/ReplayProtoSnapshot.tla', import.meta.url)), path.join(scratch, 'ReplayProtoSnapshot.tla'));
  writeFileSync(path.join(scratch, 'Mutant.cfg'), 'CONSTANT Capture = FALSE\nSPECIFICATION Spec\nINVARIANT CheckedMatchesDecoded\n');
  const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'ReplayProtoSnapshot.tla'], { cwd: scratch });
  if (result.error) throw result.error;
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.status === 0 || !output.includes('Invariant CheckedMatchesDecoded is violated')) {
    process.stderr.write(output);
    throw new Error('expected ReplayProtoSnapshot capture counterexample');
  }
  process.stdout.write('Expected counterexample: ReplayProtoSnapshot/Capture/CheckedMatchesDecoded\n');
} finally { rmSync(scratch, { recursive: true, force: true }); }
