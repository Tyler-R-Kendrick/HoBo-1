import { strict as assert } from 'node:assert';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bounded, runTlc, tlcJobs } from '../support/tlc.mts';

const engine = await import(pathToFileURL(path.resolve(process.env.POOL_ROUTING_ENGINE ?? 'scripts/ci/pool-routing.mts')).href);
const models = fileURLToPath(new URL('../models/', import.meta.url));
const fixturePath = path.resolve('scripts/test/fixtures/pool-routing-counterexamples.json');

const MUTATIONS: Record<string, readonly string[]> = {
  'admit-down': ['NeverExcluded', 'DownGetsNothing', 'ProvenFirst', 'ProportionalShare', 'SelfHostedWhenCapacity', 'HostedOnlyWhenNoCapacity'],
  'admit-sampled-out': ['NeverExcluded', 'ProportionalShare'],
  'unproven-zero': ['IdleRegisteredEligible', 'HostedOnlyWhenNoCapacity', 'SelfHostedWhenCapacity', 'ProvenFirst', 'ProportionalShare', 'NonzeroChance'],
  'probational-equal': ['ProvenFirst', 'ProportionalShare'],
  'priority': ['ProportionalShare'],
  'double-count': ['ProportionalShare'],
  'off-by-one': ['NeverExcluded', 'PickedFreeSlot', 'ProvenFirst', 'ProportionalShare'],
  'drop-box': ['HostedOnlyWhenNoCapacity', 'SelfHostedWhenCapacity', 'ProvenFirst', 'ProportionalShare', 'NonzeroChance'],
  'no-decrement': ['WithinCapacity'],
  'batch-ladder': ['BatchIsAuto'],
  'matcher-always-empty': ['WorkConservation'],
  'cross-class': ['PriceClassKept', 'ProvenFirst', 'ProportionalShare', 'NonzeroChance'],
};
const INVARIANTS = ['TypeOK', 'NeverExcluded', 'PickedFreeSlot', 'ProvenFirst', 'WithinCapacity', 'HostedOnlyWhenNoCapacity', 'SelfHostedWhenCapacity', 'PriceClassKept', 'BatchIsAuto', 'IdleRegisteredEligible', 'DownGetsNothing', 'ProportionalShare', 'NonzeroChance', 'Placeable', 'WorkConservation'];

type State = { obs: Record<string, string>; free: Record<string, number>; running: Record<string, number>; qd: number; idle: Record<string, number> };

function parseFunction(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [, key = '', value = ''] of text.matchAll(/"([^"]+)"\s*:>\s*("[^"]*"|-?\d+)/gu)) out[key] = value.replace(/^"|"$/gu, '');
  return out;
}

function lastState(log: string): State {
  const states = log.split(/\nState \d+: /u).slice(1);
  assert.ok(states.length > 0, 'TLC printed no trace');
  const last = states.at(-1) ?? '';
  const field = (name: string) => {
    const match = last.match(new RegExp(`/\\\\ ${name} = (\\([^)]*\\))`, 'u'));
    assert.ok(match?.[1], `trace state has no ${name}`);
    return parseFunction(match[1]);
  };
  const num = (record: Record<string, string>) => Object.fromEntries(Object.entries(record).map(([k, v]) => [k, Number(v)]));
  const qd = Number(last.match(/\/\\ qd = (\d+)/u)?.[1] ?? 0);
  return { obs: field('obs'), free: num(field('free')), running: num(field('running')), qd, idle: num(field('idle')) };
}

const specStanding = (obs: string) => obs === 'healthy' || obs === 'unproven-idle' ? 'proven' : obs === 'degraded-in' ? 'probational' : 'excluded';
const priceClass = (label: string) => label === 'agent37' || label === 'boat' ? 'prepaid' : 'free';
function observation(label: string, obs: string, freeSlots: number) {
  const health = obs === 'healthy' ? 'healthy' : obs === 'down' ? 'down' : obs.startsWith('degraded') ? 'degraded' : 'unproven';
  return { id: label, label, tier: 'fleet', health, freeSlots, reason: label, priceClass: priceClass(label),
    idleOnPage: obs === 'unproven-idle' ? Math.max(1, freeSlots) : 0,
    trafficShare: obs.startsWith('degraded') ? 0.5 : obs.startsWith('unproven') ? 0.25 : obs === 'healthy' ? 1 : 0,
    sample: obs.endsWith('-out') ? 0.9 : 0.1 };
}

function engineStates(state: State): State[] {
  const degraded = { ...state, obs: Object.fromEntries(Object.entries(state.obs).map(([p, o]) => [p, o.startsWith('sampled-') ? `degraded-${o.slice('sampled-'.length)}` : o])) };
  const quiet = { ...state, obs: Object.fromEntries(Object.entries(state.obs).map(([p, o]) => [p, o === 'sampled-out' ? 'unproven-out' : o.startsWith('sampled-') ? `degraded-${o.slice('sampled-'.length)}` : o])) };
  return Object.values(state.obs).includes('sampled-out') ? [degraded, quiet] : Object.values(state.obs).some((o) => o.startsWith('sampled-')) ? [degraded] : [state];
}

function at<V>(record: Readonly<Record<string, V>>, key: string): V {
  const value = record[key];
  if (value === undefined) throw new Error(`no value for ${key}`);
  return value;
}

function engineViolations(state: State): string[] {
  const order = Object.keys(state.obs).sort();
  const observations = order.map((label) => observation(label, at(state.obs, label), at(state.free, label)));
  const usableFree = order.some((p) => specStanding(at(state.obs, p)) !== 'excluded' && at(state.free, p) > 0 && priceClass(p) === 'free');
  const cheapest = usableFree ? 'free' : 'prepaid';
  const slots = (tier: string) => order.reduce((sum, p) => sum + (specStanding(at(state.obs, p)) === tier && priceClass(p) === cheapest ? at(state.free, p) : 0), 0);
  const tier = slots('proven') > 0 ? 'proven' : 'probational';
  const weight = (p: string) => specStanding(at(state.obs, p)) === tier && priceClass(p) === cheapest && at(state.free, p) > 0 ? at(state.free, p) : 0;
  const total = order.reduce((sum, p) => sum + weight(p), 0);
  const capacity = slots('proven') + slots('probational') > 0;
  const bad = new Set<string>();
  const queue = Array.from({ length: state.qd }, (_, id) => ({ id, name: 'unit tests', labels: ['ubuntu-24.04'], createdAtMs: 0 }));
  const healthyWithSlot = order.some((p) => at(state.obs, p) === 'healthy' && at(state.free, p) > 0);
  if (healthyWithSlot && queue.length > 0 && engine.pickJob(queue, engine.JOB_MATCHERS.local, 3_600_000) === undefined) bad.add('WorkConservation');
  const counts = new Map<string, number>();
  for (const mode of ['auto']) {
    for (let ticket = 0; ticket < Math.max(total, 1); ticket += 1) {
      const choice = engine.choosePool(observations, total === 0 ? 0 : (ticket + 0.5) / total);
      const out = choice.kind === 'pool' ? choice.pool.label : 'hosted';
      if (out === 'hosted' ? capacity : !capacity) bad.add(out === 'hosted' ? 'HostedOnlyWhenNoCapacity' : 'SelfHostedWhenCapacity');
      if (out !== 'hosted') {
        if (specStanding(at(state.obs, out)) === 'excluded') bad.add('NeverExcluded');
        if (priceClass(out) !== cheapest) bad.add('PriceClassKept');
        if (slots('proven') > 0 && specStanding(at(state.obs, out)) !== 'proven') bad.add('ProvenFirst');
        if (!(at(state.free, out) > 0)) bad.add('PickedFreeSlot');
        if (mode === 'auto') counts.set(out, (counts.get(out) ?? 0) + 1);
      }
    }
  }
  if (total > 0) for (const p of order) if ((counts.get(p) ?? 0) !== weight(p)) bad.add('ProportionalShare');
  return [...bad];
}

const scratch = mkdtempSync(path.join(os.tmpdir(), 'hobo-pool-routing-mutants-'));
const recorded: { mutation: string; violated: string; state: State }[] = [];
let failed = false;
try {
  const mutations = Object.entries(MUTATIONS);
  const logs = await bounded(mutations, tlcJobs, ([mutation]) => {
    const dir = path.join(scratch, mutation);
    mkdirSync(dir);
    copyFileSync(path.join(models, 'PoolRouting.tla'), path.join(dir, 'PoolRouting.tla'));
    writeFileSync(path.join(dir, 'Mutant.cfg'), `CONSTANTS\n    Agent37 = "agent37"\n    Boat = "boat"\n    Box = "box"\n    Trunk = "hobo-trunk"\n    Size = 4\n    Cap = 1\n    Mutation = "${mutation}"\nINIT Init\nNEXT Next\nINVARIANTS\n${INVARIANTS.map((name) => `    ${name}`).join('\n')}\n`);
    return runTlc(dir, path.join(dir, 'states'), 'Mutant.cfg', 'PoolRouting.tla');
  });
  for (const [index, [mutation, expected]] of mutations.entries()) {
    const log = logs[index] ?? '';
    const violated = log.match(/Invariant (\w+) is violated/u)?.[1];
    if (!violated || !expected.includes(violated)) {
      failed = true;
      console.log(`FAIL ${mutation}: expected a counterexample to ${expected.join(' or ')}, TLC said ${violated ?? 'no violation'}`);
      continue;
    }
    const states = engineStates(lastState(log));
    const engineBad = states.flatMap((state) => engineViolations(state).filter((name) => name !== 'WithinCapacity').map((name) => `${name} in ${JSON.stringify(state)}`));
    if (engineBad.length > 0) {
      failed = true;
      console.log(`FAIL ${mutation}: the real engine also violates ${engineBad.join('; ')}`);
      continue;
    }
    for (const state of states) recorded.push({ mutation, violated, state });
    console.log(`PASS ${mutation}: TLC counterexample to ${violated}; the engine holds every invariant in that state`);
  }
  if (process.env.POOL_ROUTING_WRITE_COUNTEREXAMPLES === '1') {
    writeFileSync(fixturePath, `${JSON.stringify(recorded, null, '\t')}\n`);
    console.log(`wrote ${recorded.length} counterexamples to ${fixturePath}`);
  } else {
    const kept = JSON.parse(readFileSync(fixturePath, 'utf8')) as { mutation: string }[];
    const missing = Object.keys(MUTATIONS).filter((m) => !kept.some((entry) => entry.mutation === m));
    if (missing.length > 0) {
      failed = true;
      console.log(`FAIL the replay fixture lacks counterexamples for ${missing.join(', ')}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failed) process.exit(1);
