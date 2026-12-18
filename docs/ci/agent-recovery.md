---
type: CI Runbook
title: "Recover agent workers without replaying actions"
description: "Rehearse worker replacement, compare independent receipts, and decide when it is safe to restore access."
tags: [hobo, ci, agents, recovery, runbook]
---

# Recover agent workers without replaying actions

Use this procedure after a worker loses its journal, a region goes offline,
or a provider stops responding after accepting a request. The incident
commander owns the write freeze. A backup operator restores into a separate
failure domain. A second operator checks the destination before reopening
any writer. Keep the independent alert receiver running throughout.

## Rehearse from a clean checkout

Use the [development tools](../development/mise.md) and locked dependencies.
Run from the repository root on a disposable Linux host with Node 24.
These suites supply isolated event stores, keys, clocks and destinations.
They need no tenant credentials. Do not attach an existing worker directory.
Fleet refuses key storage inside a Git checkout. Use a private temporary
directory outside every checkout, including the parent of a linked worktree.
The subshell below assumes a writable, non-repository `/var/tmp`.

```sh
(
set -eu
TMPDIR=$(mktemp -d /var/tmp/hobo-recovery.XXXXXXXX)
export TMPDIR
trap 'rm -rf -- "$TMPDIR"' EXIT
git rev-parse HEAD
pnpm exec turbo run build --filter=@hobo/fleet-agent --filter=@hobo/runtime-core --filter=@hobo/ci-agent --filter=@hobo/cd-core --concurrency=2
pnpm exec vitest run --reporter=verbose --no-file-parallelism packages/internal/fleet/agent/test/keystore/recovery.test.ts packages/internal/fleet/agent/test/install/release.test.ts
pnpm exec vitest run --reporter=verbose --no-file-parallelism packages/internal/runtime/core/test/authoring/agent-task.test.ts packages/internal/runtime/core/test/authoring/workflow-journal-compat.test.ts
pnpm exec vitest run --reporter=verbose --no-file-parallelism packages/internal/providers/ci/queue-agent/test/improvement.test.ts packages/internal/providers/ci/queue-agent/test/publication.test.ts
pnpm exec vitest run --reporter=verbose --no-file-parallelism packages/internal/cd/core/test/telemetry/observer.test.ts packages/internal/cd/core/test/telemetry/recovery.test.ts
)
```

Stop on a failed command, a skipped test or a missing file. Record the
revision and the counts for each pair of suites. Confirm these outcomes
before attempting the isolated tenant drill.

1. The replacement keeps its own authority. A failed readiness check
   restores the previous service definition.
2. A stale writer and a restored journal with an older receipt cannot send.
   Check reader compatibility separately from permission to resume writing.
3. Lost GitHub acknowledgements trigger lookup. A competing writer cannot
   create a second issue while the list is stale.
4. The incident survives worker replacement. Incomplete telemetry cannot
   establish recovery.

## Establish recovery objectives

Before the tenant drill, record the incident ID, tenant, Camp, source and
destination regions, named operators and the approved limits below. A missing
approval holds the affected service read-only. The table gives exercise
targets. Production limits require the service owner's acceptance.

| Data class | Maximum loss (RPO) | Maximum time (RTO) | Evidence |
| --- | --- | --- | --- |
| Grants, policy, deletion history and writer epochs | Zero committed changes | 15 minutes | Fresh authority and revocation checks |
| Task journal, approvals and action receipts | Zero acknowledged actions | 30 minutes | Stream heads and destination receipts |
| Relay configuration and worker enrollment | Zero unreviewed changes | 30 minutes | Verified revision, readiness and new enrollment |
| Rebuildable audit and monitoring views | 5 minutes | 15 minutes | Source offsets and an independent probe |

Start the outage clock when the primary becomes unavailable. Stop each
clock only when the replacement passes its independent check. Compare the
last accepted pre-fault sequence with the last contiguous recovered sequence.
Count missing records and measure the uncovered time interval. A missing
source head leaves loss unknown. Record both wall time and restore time.

## Restore one tenant

1. **Fence the primary.** Pause dispatch and publication, disable writes
   and revoke old enrollment at the authority. Drain active claims. Verify
   the old worker cannot renew a lease or publish. If the region is
   unreachable, require an independent fence before admitting a replacement.
   Record the last probe and alert receipt. Keep ordinary CI and deterministic
   monitoring separate from model availability.
2. **Select the recovery point.** Obtain the verified worker package, prior
   compatible release, immutable backup and independently held catalog point.
   Use the owner's private store session for approved recovery access. Keep
   secret values out of the incident record. Verify the artifact signature,
   tenant, schema, stream and deletion history. Reject a foreign snapshot,
   missing key or damaged record. Quarantine the affected stream and retain
   its encrypted original for review.
3. **Restore read-only.** Follow the [fleet restore procedure](../../packages/internal/fleet/agent/README.md#offline-worker-promotion-and-recovery).
   Issue fresh credentials. Restore the encrypted worker projection separately
   from the authoritative journal. Apply current deletions before rebuilding
   audit views. Read a known checkpoint with each supported reader. On a
   schema mismatch restore the prior compatible reader and keep writes off.
   Never roll back the authority or resurrect retired grants.
4. **Compare histories.** Follow the [operation checks](../../packages/internal/runtime/core/README.md#checkpoint-recovery-and-approval-fencing).
   Compare the stream ID, sequence and digest with the independent marker.
   If either side is ahead, preserve both, reconstruct the missing history
   from verified records and obtain independent review. Never reset the
   marker or use another send to discover whether an operation succeeded.
5. **Reconcile each ambiguous result.** For GitHub, check the installation,
   repository, bot identity, marker and acknowledged body against the current
   issue or review. For a release, compare the operation ID, artifact digest,
   target and generation with the destination receipt and observed revision.
   Replay a confirmed result locally. Leave a missing, conflicting or
   inaccessible result fenced. Recheck after the provider reconnects.
6. **Test the replacement.** Restart the relay, verify readiness and repeat
   an authorized read. Replay a duplicate delivery in the isolated tenant.
   Check the external action count has not increased. Disconnect inference,
   then confirm a fresh synthetic probe reaches the independent receiver.
   Compare incident IDs and receipt times across the outage. A monitoring
   gap requires escalation even if every worker is healthy.
7. **Reopen one writer.** Require fresh authorization and an independent
   check of all recovery limits. Resume observation first. Admit one
   approved operation under a new epoch, check its receipt and reject the
   old epoch again. On any mismatch disable writes, restore the last verified
   definition and return to history comparison.

Record the old and new revision, backup age, measured loss and elapsed time
per class, denied actions, unresolved receipts, probe gap and approval IDs.
Assign each failure an owner and repeat the failed scenario before promotion.
Remove the disposable tenant and revoke drill access after preserving the
redacted report under the incident retention policy.
