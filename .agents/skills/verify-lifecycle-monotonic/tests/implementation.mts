import { strict as assert } from 'node:assert';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const stationsRoot = process.env.LIFECYCLE_STATIONS_SOURCE_ROOT ?? path.resolve('packages/internal/core/stations/src');
const mcpRoot = process.env.LIFECYCLE_MCP_SOURCE_ROOT ?? path.resolve('apps/mcp/src');
const load = (root: string, file: string) => import(pathToFileURL(path.join(root, file)).href);
const { StationService, foldStationEvents } = await load(stationsRoot, 'station-service.ts');
const { STATION_EVENTS } = await load(stationsRoot, 'events.ts');
const capture = await load(mcpRoot, 'secret-capture/index.ts');

type StationEventLike = { type: string; seq: number; data: Record<string, unknown> };

function station() {
  let tick = 0;
  const svc = new StationService({ stationId: 'station:lifecycle', now: () => new Date(Date.UTC(2026, 11, 17, 0, 0, tick++)).toISOString() });
  svc.create({ name: 'lifecycle', isolation: { tenant: 'acme', residency: 'local', airgap: false, trustDomain: 'acme.hobo.local' }, dataDir: '/station' });
  const rail = svc.publishRail({ id: 'rail:lifecycle', name: 'lifecycle', version: '1.0.0' });
  return { svc, hash: rail.contentHash as string };
}

function redeliver(events: readonly StationEventLike[], ...copies: StationEventLike[]) {
  let seq = events.at(-1)?.seq ?? 0;
  return foldStationEvents([...events, ...copies.map((event) => ({ ...event, seq: ++seq }))]);
}

function eventOf(events: readonly StationEventLike[], type: string) {
  const event = events.find((candidate) => candidate.type === type);
  assert.ok(event, `${type} was appended`);
  return event;
}

{
  const { svc, hash } = station();
  svc.activateRail(hash);
  svc.retireRail(hash);
  const state = redeliver(svc.events, eventOf(svc.events, STATION_EVENTS.RailActivated));
  assert.equal(state.rails[hash].activationStatus, 'retired', 'a redelivered activation must not revive a retired rail');
  assert.notEqual(state.occupancy.activeRailHash, hash, 'a retired rail must not become the active rail again');
  console.log('PASS: TerminalAbsorbing — redelivered activation after retirement');
}
{
  const { svc, hash } = station();
  svc.retireRail(hash);
  const deactivation = { ...svc.events[0], type: STATION_EVENTS.RailDeactivated, data: { contentHash: hash } };
  assert.equal(redeliver(svc.events, deactivation).rails[hash].activationStatus, 'retired', 'a late deactivation must not revive a retired rail');
  console.log('PASS: TerminalAbsorbing — late deactivation after retirement');
}
{
  const { svc, hash } = station();
  svc.activateRail(hash);
  svc.close();
  const state = redeliver(svc.events, eventOf(svc.events, STATION_EVENTS.Created));
  assert.equal(state.occupancy.status, 'closed', 'a redelivered creation must not reopen a closed station');
  assert.equal(state.occupancy.activeRailHash, hash, 'a redelivered creation must not reset the active rail');
  console.log('PASS: TerminalAbsorbing — redelivered creation after close');
}
{
  const { svc, hash } = station();
  svc.approveRail(hash);
  svc.activateRail(hash);
  const state = redeliver(svc.events, eventOf(svc.events, STATION_EVENTS.RailPublished), eventOf(svc.events, STATION_EVENTS.RailApproved));
  assert.equal(state.rails[hash].activationStatus, 'active', 'a republish or redelivered approval must not lower an active rail');
  assert.equal(svc.publishRail({ id: 'rail:lifecycle', name: 'lifecycle', version: '1.0.0' }).activationStatus, 'active');
  console.log('PASS: VersionMonotonic — republish and redelivered approval keep an active rail active');
}

const SPEC = capture.secretCaptureSpec({ name: 'DEPLOY_TOKEN', target: 'deploy', label: 'Deployment token', purpose: 'Lifecycle check.', minBytes: 8, maxBytes: 256, charset: 'printable-line' });
const FORM = { apps: false, formElicitation: true, urlElicitation: false };

async function captureEndedMidDelivery(ending: 'end' | 'expire') {
  const clock = { at: Date.parse('2026-12-17T10:00:00Z') };
  const gates: (() => void)[] = [];
  let writes = 0;
  const connector = {
    async status() { return { connected: true, storeRef: 'secref://memory', writable: true, writerSpec: 'STORE_WRITER_CLIENT_SECRET' }; },
    async authorizeWriter() { throw new Error('unused'); },
    async store(target: string, secret: { name: string }) {
      writes += 1;
      await new Promise<void>((resolve) => gates.push(resolve));
      return { ref: `secref://${target}/${secret.name}` };
    },
    async endWriterSession() { return 'none'; },
  };
  const app = capture.createSecretCaptureApp({ specs: [SPEC], connector, remote: true, now: () => clock.at, ttlMs: 1000, elicit: async () => ({ action: 'accept', content: { value: 'deploy-token-value' } }) });
  const first = app.callTool(capture.CAPTURE_SECRET_TOOL, { name: 'DEPLOY_TOKEN' }, FORM);
  while (gates.length === 0) await new Promise<void>((resolve) => setImmediate(resolve));
  const ticketId = app.events().find((event: { type: string }) => event.type === 'secret.CaptureOpened').ticketId;
  const stateOf = async () => (await app.callTool(capture.SECRET_CAPTURE_STATUS_TOOL, { ticketId }, FORM)).result.structuredContent.state;
  if (ending === 'end') await app.callTool(capture.END_SECRET_CAPTURE_TOOL, {}, FORM);
  else clock.at += 2000;
  const ended = await stateOf();
  assert.equal(ended, ending === 'end' ? 'closed' : 'expired');
  gates.shift()?.();
  const answer = await first;
  assert.equal(answer.kind === 'error' || answer.result.isError, true, `a capture ${ending === "end" ? "ended" : "expired"} mid-delivery must refuse the submission`);
  assert.equal(await stateOf(), ended, `TerminalAbsorbing: ${ended} must not become stored`);
  const after = app.events().map((event: { type: string }) => event.type);
  assert.equal(after.includes('secret.CaptureStored'), false, 'AtMostOnceDelivery: no stored fact after the capture ended');
  assert.equal(writes, 1, 'AtMostOnceDelivery: one write');
  await app.close();
  console.log(`PASS: TerminalAbsorbing and AtMostOnceDelivery — capture ${ending === "end" ? "ended" : "expired"} mid-delivery`);
}

await captureEndedMidDelivery('end');
await captureEndedMidDelivery('expire');
