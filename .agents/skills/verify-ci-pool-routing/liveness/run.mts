import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const here = fileURLToPath(new URL('./', import.meta.url));
const models = fileURLToPath(new URL('../models/', import.meta.url));
const timeoutMs = Number(process.env.FORMAL_MODEL_TIMEOUT_SEC ?? 3000) * 1000;
const MUTANTS = process.env.LIVENESS_SKIP_MUTANTS === '1' ? [] : ['drop-box', 'unproven-zero'];

function tlc(cwd: string, config: string) {
  const run = runModelCheck(['-workers', '1', '-fp', '0', '-lncheck', 'final', '-config', config, 'PoolRoutingLiveness.tla'], { cwd, timeoutMs });
  return `${run.stdout}\n${run.stderr}\nexit ${run.status ?? 'none'} signal ${run.signal ?? 'none'} ${run.error?.message ?? ''}`;
}

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-pool-liveness-'));
let failed = false;
try {
  copyFileSync(path.join(models, 'PoolRouting.tla'), path.join(scratch, 'PoolRouting.tla'));
  copyFileSync(path.join(here, 'PoolRoutingLiveness.tla'), path.join(scratch, 'PoolRoutingLiveness.tla'));
  copyFileSync(path.join(here, 'PoolRoutingLiveness.cfg'), path.join(scratch, 'PoolRoutingLiveness.cfg'));
  const base = tlc(scratch, 'PoolRoutingLiveness.cfg');
  if (/No error has been found/u.test(base)) console.log('PASS PoolRoutingLiveness: Placed and EligibleServed hold (3 pools, 1 slot, weak fairness)');
  else {
    failed = true;
    console.log(`FAIL PoolRoutingLiveness\n${base.slice(-1500)}`);
  }
  for (const mutation of MUTANTS) {
    writeFileSync(path.join(scratch, 'Mutant.cfg'), `CONSTANTS\n    Agent37 = "agent37"\n    Boat = "boat"\n    Box = "box"\n    Trunk = "hobo-trunk"\n    Size = 3\n    Cap = 1\n    Mutation = "${mutation}"\nSPECIFICATION Spec\nPROPERTIES\n    Placed\n    EligibleServed\n`);
    const log = tlc(scratch, 'Mutant.cfg');
    if (/Temporal propert(?:ies were|y \S+ was) violated/u.test(log)) console.log(`PASS liveness mutation ${mutation}: TLC found a behaviour in which an eligible pool is never served`);
    else {
      failed = true;
      console.log(`FAIL liveness mutation ${mutation}: expected a temporal counterexample`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failed) process.exit(1);
