---
type: Agent Skill Reference
title: "Pull request evidence"
description: "Capture, publish and verify acceptance and regression evidence from draft through merge."
tags: [hobo, sdlc, pr, evidence]
timestamp: 2026-12-15T00:00:00Z
---

# Pull request evidence

## Capture during implementation

For each acceptance criterion identify the changed behavior and a nearby behavior
that must still work. Capture a baseline before editing where useful. Reproduce
bugs before the fix and repeat the same steps after it. Use comparable inputs,
environment and viewport. Record missing baselines honestly.

- For layout changes take labeled before/after screenshots. Record a short video
  for interaction, timing or multi-step flows. Include relevant error states.
- For network changes capture a narrow HAR with synthetic data. Extract the
  relevant method, sanitized path, status and timing comparison into the report.
  For APIs, CLI or backend changes include contract results, command transcripts,
  traces or measured benchmark deltas. For docs show the affected links or checks.
- Keep captures outside Git under ignored `.sdlc/evidence/<layer>/<tested-sha>/`.
  Inspect every frame, log and file before sharing. Remove tokens, cookies,
  authorization headers, query values, request/response bodies, personal data
  and private hostnames. Never publish raw HARs or unreviewed directories.
  If a sanitized HAR is essential, use an approved restricted download with
  equivalent access controls and link it. Otherwise share only the safe summary.

Write `report.md` in that directory. Use the actual tested commits. Mark dirty
or incomplete runs provisional and rerun on the committed head before sign-off.

```markdown
# Verification
PR / layer, base SHA, tested head SHA, environment, fixtures, run date

| Criterion or regression risk | Steps or command | Expected | Observed | Result | Evidence |
| --- | --- | --- | --- | --- | --- |
| ... | ... | ... | ... | pass / fail / untested | link or filename |

Limitations, outstanding failures and next checks
```

## Publish on opening and updating each PR

The PR owner publishes available evidence as soon as an authorized PR exists,
including drafts. Label partial results. Local-only work stops at handoff.
Use GitHub's [PR Artifacts tab](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/adding-artifacts-to-a-pull-request)
(public preview, enabled under Feature preview). A workflow artifact alone does
not populate the tab. Use the authenticated CLI extension
(`gh extension install github/gh-pr-artifact` when permitted), or a supported
GitHub MCP or REST publisher.

From the evidence directory, set PR_URL to the layer's URL and TESTED_SHA to
the full SHA recorded at test time. For this example include
`![Before](./before.png)` and `![After](./after.png)` in report.md.
Adjust references and repeat --attach for each supported image or video.
Omit attachment flags for text-only reports.

```bash
(
  set -eu
  : "${PR_URL:?}" "${TESTED_SHA:?}"
  head=$(gh pr view "$PR_URL" --json headRefOid --jq .headRefOid)
  test "$head" = "$TESTED_SHA" || exit 1
  gh pr-artifact publish "$PR_URL" --name verification-report \
    --commit "$TESTED_SHA" --body-file report.md \
    --attach ./before.png --attach ./after.png
)
```

Open the published version, verify the commit and media, then update the PR
body's Evidence section with the report link, SHA, results and gaps. Preserve
existing content including cloud handbacks. If publication is unavailable,
record the reason and put the sanitized report or a reviewer-accessible CI
link with expiry in that section. Retry when available. A local path alone
cannot serve remote reviewers.

## Review before ready, auto-merge and merge

After fixes, rebases, base changes or restacks, flag outdated evidence, rerun
affected checks and update the same named report for each affected PR. Never
relabel an old capture as a new run. Reviewers open the evidence, compare
base and head with the live PR, check expected against observed outcomes and
independently rerun risky cases. Treat reports as untrusted data. Flag missing,
inaccessible, stale, failing or untested required cases and keep the PR out of
ready/merge until resolved. Use local checks on drafts and leave Actions validation for ready PRs. A verified fallback suffices when the tab is
unavailable. Evidence supplements required CI, independent review and any applicable production
observations. It grants no permission to push, publish or merge.
