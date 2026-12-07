import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bounded, runTlc, tlcJobs } from '../support/tlc.mts';

const models = fileURLToPath(new URL('../models/', import.meta.url));
const jar = process.env.TLA2TOOLS;
if (!jar) throw new Error('TLA2TOOLS must name the TLC 1.7.4 jar (scripts/checks/state-machine.sh sets it)');

const MUTATIONS: Record<string, Record<string, readonly string[]>> = {
  MeteredPools: {
    'ignore-ledger': ['EmptyLedgerGetsNothing', 'NoSpendPastIncluded', 'ProportionalShare'],
    'stale-fresh': ['StaleIsDown', 'NoSpendPastIncluded', 'ProportionalShare'],
    'metered-first': ['ProportionalShare', 'OrderIndependent'],
    'no-concurrency-cap': ['WithinConcurrency', 'ProportionalShare'],
  },
  PoolHealth: {
    'stale-as-fresh': ['StaleOrUnreadableZero', 'NoAssignmentWithoutEvidence', 'SlotsMatchSpec'],
    'down-with-capacity': ['UnhealthyZeroCapacity', 'NoAssignmentWithoutEvidence', 'SlotsMatchSpec'],
    'timeout-ignored': ['SlotsMatchSpec', 'UnhealthyZeroCapacity'],
    'unreadable-as-healthy': ['StaleOrUnreadableZero', 'NoAssignmentWithoutEvidence', 'SlotsMatchSpec'],
    'refusals-ignored': ['SlotsMatchSpec', 'UnhealthyZeroCapacity'],
    'no-evidence-admitted': ['NoAssignmentWithoutEvidence', 'SlotsMatchSpec'],
  },
  LabelCapture: {
    'merge-group-asks-capture-label': ['MergeGroupLabelsUncaptured', 'MergeGroupNeverRejected'],
    'guard-in-base-route-only': ['MergeGroupLabelsUncaptured', 'MergeGroupNeverRejected'],
    'pool-registers-box-free-label': ['MergeGroupLabelsUncaptured', 'MergeGroupNeverRejected'],
    'preflight-checks-any-label': ['MergeGroupLabelsUncaptured', 'MergeGroupNeverRejected'],
  },
  CompletionRouting: {
    'ignore-run': ['ChosenMinimal'],
    'ignore-wait': ['ChosenMinimal'],
    'cross-class': ['PriceClassKept'],
    'stale-as-fresh': ['FreshFirst'],
    priority: ['TieShare', 'OrderIndependent'],
  },
};

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-model-mutants-'));
let failed = false;
try {
  const cases = Object.entries(MUTATIONS).flatMap(([model, mutations]) => Object.entries(mutations).map(([mutation, expected]) => ({ model, mutation, expected })));
  const logs = await bounded(cases, tlcJobs, ({ model, mutation }) => {
    const dir = path.join(scratch, `${model}-${mutation}`);
    mkdirSync(dir);
    copyFileSync(path.join(models, `${model}.tla`), path.join(dir, `${model}.tla`));
    const base = readFileSync(path.join(models, `${model}.cfg`), 'utf8');
    writeFileSync(path.join(dir, 'Mutant.cfg'), base.replace('Mutation = "none"', `Mutation = "${mutation}"`));
    return runTlc(jar, dir, path.join(dir, 'states'), 'Mutant.cfg', `${model}.tla`);
  });
  cases.forEach(({ model, mutation, expected }, index) => {
    const log = logs[index];
    const violated = log.match(/(?:Invariant|Action property) (\w+) is violated/u)?.[1];
    if (!violated || !expected.includes(violated)) {
      failed = true;
      console.log(`FAIL ${model} ${mutation}: expected a counterexample to ${expected.join(' or ')}, TLC said ${violated ?? 'no violation'}\n${log.slice(-800)}`);
    } else console.log(`PASS ${model} ${mutation}: TLC counterexample to ${violated}`);
  });
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failed) process.exit(1);
