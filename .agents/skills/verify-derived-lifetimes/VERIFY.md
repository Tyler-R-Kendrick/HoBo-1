---
name: verify-derived-lifetimes
description: Verify that derived caches, credentials and tokens never outlive their source, stay bounded in size, and never derive from a future-dated stamp.
---

# Derived lifetimes

**Property:** A value derived from a source (a cached registry token, a device credential minted from a session ticket, an entry in a handled-items set) expires no later than its source: `DerivedExpiry <= SourceExpiry`, also after the source is shortened or revoked. Every cache holds at most its capacity. A derivation only happens while the source stamp is fresh by `isFresh(stamp, now, ttl, skew)`, so a stamp dated further ahead than the skew never feeds a cache.

**Why:** HOBO-1219. Freshness checks wrote `now - t < ttl`, which a future `t` always passes (#5147, #5180), the window edges were ambiguous (#5030, #5078), and derived lifetimes were not capped by their source: a registry token was cached forever (#5122), device credentials outlived the session ticket (#5123), and a map of handled items grew forever (#5187).

**Review baseline:** `eaacf13f`.

## Covered code and checks

- `packages/internal/core/kernel/src/freshness.ts`: `isFresh` (the model's `Fresh`) and `boundedExpiryMs` (the model's `DerivedExpiry` with `CapAtSource`). `packages/internal/core/kernel/test/freshness.property.test.ts` checks both against exact integer arithmetic with fast-check, including `NaN`, infinite and far-future values.
- `tests/implementation.mts` runs both helpers in process over every tuple with times up to 12 and skew up to 3 and requires them to equal the model's definitions, and checks that unusable input gives an already-expired `0`.
- The `anti-slop-hobo` Oxlint rules (`tools/oxlint/anti-slop-hobo`) reject `Date.now() - stamp` window comparisons outside `isFresh` and module-level `Map`/`Set` caches that are looked up and grown without eviction, so new code keeps to the modelled shape.

From the repository root with dependencies installed, run:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-derived-lifetimes
```

The runner checks the model with the pinned checker through `scripts/lib/model-check.mts` with `-workers 1`.

## Model and evidence

`DerivedLifetimes` has two sources, three cache keys, capacity two, a TTL of two, a skew of one and a clock from zero to three. Each source starts with an expiry from one to three and a stamp from zero to five, so some stamps are dated beyond the skew. A step advances the clock (purging expired entries), derives an entry for a free key from a live, fresh source (evicting the entry that expires first when the cache is full), or shortens a source to now, cascading to the entries derived from it. It checks 17,862 distinct states and 56,886 steps and holds `TypeOK`, `DerivedWithinSource`, `CacheBounded` and `NoFutureDerivation`.

`tests/model-mutations.mts` turns off one guard at a time and requires a counterexample for each: an expiry not capped at the source and a shortening that does not cascade both break `DerivedWithinSource`, insertion without eviction breaks `CacheBounded`, and a freshness check without the future bound (`now - t < ttl` alone) breaks `NoFutureDerivation`.

The model abstracts time to small integers and treats a source as a single expiry; it does not model persistence, clocks that disagree between processes, or concurrent writers. Each migrated package keeps its own tests for its cache and credential code.

## Keep in sync

Inspect changes to the covered code since the baseline, including uncommitted changes. Replay counterexamples against real code, rerun the checks and mutations, and advance the baseline only after the model and the implementation agree.
