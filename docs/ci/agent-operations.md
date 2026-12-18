---
type: CI Runbook
title: "Operate a read-only CI agent pilot"
description: "Rehearse access denial, change inference providers, investigate a release and remove a pilot without granting write access."
tags: [hobo, ci, agents, monitoring, runbook]
---

# Operate a read-only CI agent pilot

Start with one disposable tenant, one test repository and one approved Camp.
Keep publication, merge, deployment and remediation disabled. A HoBo session,
a GitHub installation and a model entitlement are separate grants. Validate
each independently. Stop if you cannot identify the tenant or billing route.

## Rehearse without credentials

From a trusted checkout with [development tools](../development/mise.md)
and locked dependencies installed, run these checks from the repository root.
They use local fixtures. No provider account or running relay is needed.

```sh
pnpm exec turbo run build --filter=@hobo/mcp --filter=@hobo/ci-agent --filter=@hobo/cd-core
pnpm --dir apps/mcp exec vitest run test/monitoring.test.ts
pnpm --dir packages/internal/providers/ci/queue-agent exec vitest run test/harness-registry.test.ts
pnpm --dir packages/internal/cd/core exec vitest run test/telemetry/observer.test.ts
```

Require all three suites to pass. They exercise revoked reads, fresh harness
sessions and recovery after worker replacement. A skipped or empty suite
leaves that check open. Save the revision, exit status and test counts.

Next, run the [local handoff rehearsal](agent-rehearsal.md) to construct
the test grants, revoke access, swap scripted providers and verify zero
publication. Stop here for an offline walkthrough. The remaining steps
require a separately provisioned test tenant.

Run the [worker recovery drill](agent-recovery.md) before replacing an enrolled worker.

## Connect the test tenant

1. **Operator.** Use a separate OS identity, private state directory and
   installation limited to the test repository. Set `TEST_RELAY` to the approved
   HTTPS test origin. Verify its `/readyz` returns 200 and owner login is
   configured. A healthy `/healthz` alone is insufficient. Use the owner's
   private store prompt for `choose_secret_store` with the test checkout as
   `cwd`. Keep credentials,
   store coordinates and approval codes out of chat, shell history and reports.
   For the connection step of [CI setup](setup-guide.md), select the test relay
   explicitly. Stop after connection.

   ```sh
   hobo ci connect --relay "${TEST_RELAY:?set the approved test origin}"
   ```

2. **Developer.** Obtain the same test origin from the operator. Set
   `TEST_RELAY` in your shell and run this read from the connected checkout.

   ```sh
   HOBO_SESSION_MODE=required hobo ci status --relay "${TEST_RELAY:?set the approved test origin}" --json
   ```

   Complete GitHub approval and MFA in your own browser when prompted.
   Keep the terminal open. The process resumes once, writes the result to
   stdout and releases its relay session on exit. Use the private stderr
   text link and code with a keyboard or screen reader. If expired, start a
   fresh read. Confirm the expected repository and installation before proceeding.
3. **Unattended host.** CI cannot wait for device approval. Provision a
   verified OIDC profile or supported project store with workload identity.
   Keep required mode enabled in the managed launcher and enforce grants on
   the server too. For `HOBO_CI_SECRET_STORE_SESSION_REQUIRED`, have the owner
   reconnect the intended store in the same workspace. See
   [command sessions](../../apps/cli/README.md#command-session-enforcement)
   and [CI errors](errors.md).

## Discover tools and recover a denied read

Use the [scoped monitoring host](../../apps/mcp/README.md#scoped-monitoring).
The operator binds a verified identity, absolute workspace, Camp and current
grant version through `restrictMonitoring`. Give the test principal only the
`ci-reader` profile with `hobo:mcp / tool:ci / call`.

1. **External agent.** Initialize the authenticated MCP connection and request
   `tools/list`. The host should use `listTools(auth)`. Expect only `ci` on
   this profile. Stop on unexpected tools. A static catalog cannot prove access.
2. Send `tools/call` with parameters `{"name":"ci","arguments":{"args":["status"]}}`.
   Leave tenant, path and Camp to the host. Verify the scoped result. On
   `MCP_OWNER_APPROVAL_PENDING`, wait for the owner and repeat only that read.
3. **Operator.** Revoke the test grant version. Verify discovery is empty
   and the same read returns `denied`. Check the deny decision in the audit
   sink. If the read still succeeds, disconnect the host and escalate.
4. Verify the subject, tenant, delegation, workspace and Camp. Issue a fresh
   grant with the same narrow scope, reconnect and repeat discovery and
   status. Never retry under the local operator's identity.

## Replace a provider

Stop new turns, drain the agent and save the approved configuration revision
and journal. Leave deterministic CI running. Follow the
[queue engine contract](../../packages/internal/providers/ci/queue-agent/README.md).
Set the host's `agent.mode` to `observe`, approve one engine and remove fallback
routes. Bind the reviewed configuration through `trustedConfig`. Check
`authorizeEngine` before resolving credentials and supply the corresponding
`harnessRunner` from a dedicated registry. A repository cannot approve itself.

Revoke the previous grant and confirm its next turn is denied. Check the
replacement's version, account, host, data scope, billing and limits before
issuing a new grant. Use only owner-managed credential references where
supported. Never forward a personal login to a shared worker. No subscription
coverage is implied. Run one controlled observation with a known fixture on
the restricted host. Require the expected engine, validated result, measured
usage and zero GitHub writes. An idle queue proves no inference. On failure,
drain and restore the prior configuration with a freshly verified grant, or
leave inference off.

## Drill an incident and remove the pilot

1. Replay the observer suite above. Compare the baseline and candidate for
   the same tenant, region and release pair. Follow the evidence references
   from alert to promotion. Missing data stays unknown. Require sustained clean
   evidence and one recovery verification request across worker restart.
2. For a test deployment, grant a separate `sre` principal `tool:deploy`.
   Discover `deploy` and read `{"args":["status"]}` then
   `{"args":["logs"]}` for counts. For timestamps and evidence digests,
   request a separate `tool:monitoring-releases` grant and installed projection.
   Read `monitoring-releases` with empty arguments, then pass each returned
   cursor as the only entry in `args` until `complete` is true. Treat unavailable
   or incomplete evidence as unknown. Keep probes running if inference fails.
   Escalate a regression to delivery operations. Monitoring grants no rollback.
3. **Fence.** Pause pilot dispatch and automatic restarts at the supervisor.
   Revoke the worker enrollment and publication grant at the authority. For
   outbound workers call `setWrites(false)` and check the old publication
   guard returns false. A stopped process alone cannot fence a stale claim.
4. **Drain.** For the [queue daemon](../../packages/internal/providers/ci/queue-agent/src/daemon-main.ts)
   use the supervisor to send SIGTERM to the verified pilot process. Wait
   for `agent.stopped`, exit code zero and no replacement process. For an
   [outbound worker](../../packages/internal/runtime/core/src/agent-outbound.ts)
   await `stop()` and verify `status().stopped` and zero active work. If drain
   stalls, maintain the fence, escalate and reconcile the journal against
   destination receipts before any replay.
5. **Disconnect.** Revoke provider and monitoring grants. Repeat the denied
   read. Remove the test repository from the GitHub App installation, or
   uninstall an installation dedicated to that test. Verify the installation
   no longer lists the repository and have relay operations confirm the
   connection is inactive. Revoke reusable tokens at the issuer and remove
   temporary profiles. Preserve approved audit evidence through its retention
   period. A connection-only pilot has no workflow labels to restore, machines
   to detach or adopted runners to release. Leave existing repository settings
   intact. Use [CI removal](remove.md) only for resources actually added.

## Route support

The following assignments and response targets are proposals for pilot
ratification. Before enrollment, record named primary and backup responders,
dashboard links, escalation contacts and approval dates in the tenant register.

| Symptom | Primary and dashboard owner | Backup | Evidence to inspect |
| --- | --- | --- | --- |
| Login or setup failure | Relay operations | Identity operations | Readiness and session denials |
| Unexpected inference or publication | CI engineering | Relay operations | Queue journal, grants and [CI health](health-monitor.md) |
| Regression or missing telemetry | SRE | Delivery operations | Probe freshness and incident receipts |
| Suspected disclosure | Security response | Security duty manager | Redacted audit references |

CI engineering owns this runbook. For suspected disclosure or an unauthorized
write, isolate immediately and page the primary. Target acknowledgment within
15 minutes and page the backup at that deadline. For other failures target
one business day, then escalate to the backup. Only the designated incident
communications lead should issue external updates after security review.
Use [private reporting](../../SECURITY.md) for sensitive findings and
[support](../../SUPPORT.md) for general questions. Provide UTC times,
revision, impact and redacted error codes in plain text.
