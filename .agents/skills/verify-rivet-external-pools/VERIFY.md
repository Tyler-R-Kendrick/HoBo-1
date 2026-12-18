---
name: verify-rivet-external-pools
description: Verify external service attestation and build order for shared Rivet actor pools.
---

# Rivet external pools

**Property:** A shared pool activates only when its external bindings, inventory,
host and source have been verified and remain consistent. Mixed actor pools
register their external bindings before their owner, shared actors and app.

## Covered code

- `packages/internal/providers/iac/alchemy-rivet/src/rivet-external-pool-mapper.ts` and
  `packages/internal/providers/iac/alchemy-rivet/src/rivet-bindle-messaging-mapper.ts`
  capture and attest the pool and external dependencies.
- `packages/internal/providers/iac/alchemy-rivet/test/rivet-external-pool-mapper.test.ts`
  and `packages/internal/providers/iac/alchemy-rivet/test/rivet-mixed-external-pool.test.ts`
  exercise the mapper and mixed-pool composition.
- `packages/internal/providers/iac/alchemy-rivet/test/rivet-bindle-schedule-messaging-live.test.ts`
  runs the composition against a Rivet engine.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-rivet-external-pools
```

`RivetExternalPool` models one pool, its attestation and inventory.
`RivetMixedPool` models one external dependency, owner, shared group and app.
Mutation checks remove each activation and ordering guard and witnesses reach
activation. The models assume verifier decisions and observable host state are
accurate; they do not prove the provider or external service implementation.
