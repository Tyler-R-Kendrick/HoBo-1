---
type: CI Runbook
title: "Rehearse a CI agent handoff locally"
description: "Build a disposable monitoring grant, inspect a simulated release and replace an injected conflict resolver without credentials."
tags: [hobo, ci, agents, runbook]
---

# Rehearse a CI agent handoff locally

Run the [pilot build and checks](agent-operations.md#rehearse-without-credentials)
first. Paste each block into a POSIX shell at the checkout root with Node 24.
Each process owns its fixtures in memory. Leave production secrets and provider
accounts out of this rehearsal.

## Read, revoke and reissue

The host supplies the verified `AuthContext`. Here the entire test identity,
clock, CLI response and audit sink live in the example. Real callers cannot
choose their own scope. The CLI returns only a summary through monitoring.
Observation time, evidence digest and completeness come from a separate
installed projection with its own grant.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createHoboMcpServer, restrictMonitoring } from "./apps/mcp/dist/index.js"

const camp = "yard/test", cwd = process.cwd(), tenant = "pilot"
const audit = [], calls = []
let current = 1
function grant(profile, names) {
  const version = current
  const auth = {
    tenant, subject: profile, principal: { kind: "agent", id: profile },
    scope: names.map(name => ({
      port: "hobo:mcp", resource: "tool:" + name, verbs: ["call"]
    }))
  }
  return restrictMonitoring(auth, {
    profile, cwd, camp, version: "v" + version, isCurrent: () => current === version
  })
}
const target = { campId: camp, promotions: [], observed: {}, desired: {} }
const envelopes = {
  "ci --json status": { connected: true, isolated: true },
  "deploy --json --camp yard/test status": { simulated: true, camps: [target] },
  "deploy --json --camp yard/test logs": {
    simulated: true, ...target, sets: [{}], trails: []
  }
}
const observedAtMs = Date.now()
const evidence = createHash("sha256").update(JSON.stringify(target)).digest("hex")
const server = createHoboMcpServer({
  cli: { async run(argv, options) {
    assert.equal(options.cwd, cwd)
    const key = argv.join(" ")
    calls.push(key)
    const data = envelopes[key]
    assert.ok(data)
    const stdout = JSON.stringify({ ok: true, status: "ok", code: "HOBO_OK", data })
    return { exitCode: 0, stdout, stderr: "" }
  } },
  auditSink(event) { audit.push(event.data.effect) },
  projections: {
    "monitoring-releases": async query => {
      assert.deepEqual([query.tenant, query.subject, query.cwd, query.camp, query.after],
        [tenant, "sre", cwd, camp, 0])
      return { rows: [{ seq: 1, state: "healthy", observedAtMs, evidence }], more: false }
    }
  }
})
const list = auth => server.listTools(auth).map(t => t.name).sort()
async function call(auth, name, args, expected = "ok") {
  const reply = await server.callTool(name, { args }, auth)
  console.log(name, reply.status, reply.output)
  assert.equal(reply.status, expected)
  return reply.output
}
const first = grant("ci-reader", ["ci"])
assert.deepEqual(list(first), ["ci"])
assert.equal((await call(first, "ci", ["status"])).data.connected, true)
current = 0
assert.deepEqual(list(first), [])
await call(first, "ci", ["status"], "denied")
assert.equal(calls.length, 1)
assert.ok(audit.includes("deny"))
current = 2
const second = grant("ci-reader", ["ci"])
assert.deepEqual(list(first), [])
assert.deepEqual(list(second), ["ci"])
await call(second, "ci", ["status"])
const sre = grant("sre", ["deploy", "monitoring-releases"])
assert.deepEqual(list(sre), ["deploy", "monitoring-releases"])
assert.equal((await call(sre, "deploy", ["status"])).data.desired, true)
assert.equal((await call(sre, "deploy", ["logs"])).data.sets, 1)
const page = await call(sre, "monitoring-releases", [])
assert.equal(page.complete, true)
assert.equal(page.rows[0].observedAtMs, observedAtMs)
assert.equal(page.rows[0].evidence, evidence)
current = 0
await call(second, "ci", ["status"], "denied")
await call(sre, "deploy", ["status"], "denied")
assert.equal(calls.length, 4)
console.log("Released both grants", audit)
JS
```

Expect CI success, denial, then success under a new version. The release
status shows desired state present. Logs show one set. The page prints one
timestamp in Unix milliseconds, its SHA-256 evidence reference and
`complete: true`. Both final calls must be denied.

## Swap the conflict resolver

These factory names identify scripted doubles. Replacing one does not
establish vendor eligibility. Parse the host policy separately from the
request. Reject drift, revoke the old session and verify usage and disposal.

```sh
node --input-type=module <<'JS'
import assert from "node:assert/strict"
const root = "./packages/internal/providers/ci/queue-agent/dist/"
const { createHarnessRegistry } = await import(root + "harness-registry.js")
const { createConfiguredEngines } = await import(root + "ai-sdk-engine.js")
const { parseAgentConfig } = await import(root + "config.js")
const capabilities = {
  output: "json", tools: "none", sandbox: "empty", streaming: false,
  continuation: false, accounting: "tokens", login: "subscription", unattended: false
}
const registry = createHarnessRegistry(), opened = [], closed = []
let active = "codex"
const answer = { id: 0, resolution: "const a = 3;\n", confidence: 0.9 }
const usage = { inputTokens: 8, outputTokens: 14 }
for (const id of ["codex", "pi"]) {
  registry.register({
    id, capabilities, authorize: async () => active === id,
    async open() {
      opened.push(id)
      return {
        async *stream() {
          yield { text: JSON.stringify({ regions: [answer] }) }
          yield { usage }
        },
        abort() {},
        async dispose() { closed.push(id) }
      }
    }
  })
}
function config(model) {
  return parseAgentConfig(JSON.stringify({
    mode: "observe", engines: [{ id: "pilot", kind: "harness", model }]
  }))
}
async function select(request) {
  const [engine] = await createConfiguredEngines(request, {
    trustedConfig: config(active),
    authorizeEngine: e => e.kind === "harness" && e.model === active,
    credential: () => assert.fail("Unexpected credential lookup"),
    harnessRunner: async id => registry.resolve(id, capabilities)
  })
  return engine
}
function turn(engine) {
  return engine.resolve({
    path: "src/a.ts", oursLabel: "PR", theirsLabel: "main",
    regions: [{ id: 0, ours: "const a = 1;\n", base: "const a = 0;\n",
      theirs: "const a = 2;\n", before: "", after: "" }],
    maxOutputTokens: 512, signal: AbortSignal.timeout(5000)
  })
}
await assert.rejects(select(config("pi")), /trusted host profile/)
for (const id of ["codex", "pi"]) {
  active = id
  const engine = await select(config(id))
  const result = await turn(engine)
  assert.deepEqual(result, { regions: [answer], usage })
  console.log(id, result)
  active = ""
  await assert.rejects(turn(engine), /chain denied/)
}
assert.deepEqual(opened, ["codex", "pi"])
assert.deepEqual(closed, opened)
console.log("Disposed and denied after revocation", closed)
JS
```

Both engines should return the same resolution and token counts. The registry
example has no publisher. Exercise the actual queue in observe mode separately
with its [local Git fixture](../../packages/internal/ci/agent/test/agent.test.ts).

```sh
pnpm --dir packages/internal/ci/agent exec vitest run test/agent.test.ts -t 'observe: plans and resolves locally'
```

Require one passing selected test. It creates a conflicting branch, verifies
a local resolution, and checks that remote branches remain unchanged, no
publication event appears, and comment and enqueue calls stay empty. The
other tests are intentionally filtered out. Return to the
[pilot connection steps](agent-operations.md#connect-the-test-tenant).
