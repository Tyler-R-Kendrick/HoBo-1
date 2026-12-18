import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runModelCheck } from '../../../../scripts/lib/model-check.mts';

const GUARDS = ['CapAtSource', 'CascadeShortening', 'EvictWhenFull', 'RefuseFutureStamps'] as const;
const BROKEN_BY: ReadonlyArray<readonly [(typeof GUARDS)[number], string]> = [
  ['CapAtSource', 'DerivedWithinSource'],
  ['CascadeShortening', 'DerivedWithinSource'],
  ['EvictWhenFull', 'CacheBounded'],
  ['RefuseFutureStamps', 'NoFutureDerivation'],
];
const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-derived-lifetimes-model-'));
try {
  copyFileSync(fileURLToPath(new URL('../models/DerivedLifetimes.tla', import.meta.url)), path.join(scratch, 'DerivedLifetimes.tla'));
  for (const [broken, invariant] of BROKEN_BY) {
    const flags = GUARDS.map((name) => `${name} = ${name === broken ? 'FALSE' : 'TRUE'}`).join('\n          ');
    writeFileSync(
      path.join(scratch, 'Mutant.cfg'),
      `CONSTANTS Sources = {s1, s2}\n          Keys = {k1, k2, k3}\n          Ttl = 2\n          Skew = 1\n          Capacity = 2\n          MaxTime = 3\n          ${flags}\nSPECIFICATION Spec\nINVARIANT ${invariant}\n`,
    );
    const result = runModelCheck(['-workers', '1', '-config', 'Mutant.cfg', 'DerivedLifetimes.tla'], { cwd: scratch });
    if (result.error) throw result.error;
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.status === 0 || !output.includes(`Invariant ${invariant} is violated`)) {
      process.stderr.write(output);
      throw new Error(`expected ${broken}/${invariant} counterexample`);
    }
    process.stdout.write(`Expected counterexample: ${broken}/${invariant}\n`);
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
