## Summary

-

## Package scope

- Workspace path (or repository-only) and reason for any shared files:
- Stack order and immediate base (link dependent PRs, if any):
- [ ] This PR has one independently testable purpose and changes at most one workspace package. Cross-package features use a PR stack.

## Documentation

- [ ] README/proof docs updated, or not needed because:
- [ ] If code/tooling changed, `npm run docs:freshness` passes.
- [ ] If package implementation changed, `npm run architecture:guard` passes with PACT/protobuf/CUE/parse/event evidence.
- [ ] If public CLI examples changed, `npm run docs:cli-lint` passes.
- [ ] If docs changed, `npm run docs:links` passes.

## Production observation

This tracks delivery after deployment. Review readiness requires only local
review and the applicable offline checks. Select one.

- [ ] No channel between deployed components changed.
- [ ] Observation pending an authorized deployment. Link the qualification issue and name the value to observe.
- [ ] Observed after deployment. Link the run, log or status showing a real value crossing the changed channel.

Keep the delivery claim open until the observation is recorded.

## Evidence

<!-- Start in draft. Link the sanitized Artifacts report for this layer.
If unavailable, explain why and include a safe inline report or accessible CI link.
Refresh after fixes or restacks. Never attach raw HARs or secrets. -->
- Tested head / base and environment:
- Artifacts report or fallback:
- Acceptance and regression cases (steps, expected vs observed, results):
- Gaps or failures:
- [ ] Reviewed the evidence against the current PR before marking ready or merging.

## Testing

- [ ] `npm run architecture:guard`
- [ ] `npm test`
- [ ] `npm run docs:cli-lint`
- [ ] `npm run docs:links`
- [ ] `npm run docs:coverage`
- [ ] `npm run docs:freshness`
- [ ] `node scripts/checks/sdk-contracts.ts`

## Notes / limitations

-
