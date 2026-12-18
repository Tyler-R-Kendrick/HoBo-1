---
name: verify-rivet-external-lifecycle
description: Verify revocation of external endpoint scopes in Rivet applications with and without a topic bus.
---

# Rivet external scope lifecycle

**Property:** A revoked external scope cannot authorize a new application
request or disclose a completed response. If revocation occurs while a handler
is running, its effects may already have occurred and its outcome is uncertain.

## Covered code

- `packages/internal/providers/iac/alchemy-rivet/src/rivet-bindle-messaging.ts` checks
  external scope availability around host verification for topic-backed and
  topicless applications.
- `packages/internal/providers/iac/alchemy-rivet/src/rivet-runtime.ts` checks the source
  before dispatch and before returning a response.
- `packages/internal/providers/iac/alchemy-rivet/test/rivet-external-binding.test.ts`
  checks endpoint access and host-claim separation. The existing
  `packages/internal/providers/iac/alchemy-rivet/test/rivet-bindle-messaging.test.ts`
  checks revocation during topic scope verification.
- `packages/internal/runtime/core/src/bindle-external-host.ts` owns the provider-neutral
  endpoint accessor, verifier and revocation state.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-rivet-external-lifecycle
```

`RivetExternalLifecycle` explores 18 states across both application modes with
a single request, one scope and one revocation. Its two mutations remove the
admission and response guards; four witnesses reach successful and uncertain
outcomes in each mode. The model assumes the runtime enforces the
abstract guards; it does not prove the TypeScript implementation or undo
external effects.
