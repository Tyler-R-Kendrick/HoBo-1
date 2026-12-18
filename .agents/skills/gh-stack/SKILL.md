---
name: gh-stack
description: Manage dependent branches and PRs with the official github/gh-stack extension. Split every cross-package feature into single-package PRs. Land each stack as one unit with the sdlc skill.
metadata:
  author: github + hobo
  version: "0.1.0"
---

Follow [PR evidence](../sdlc/pr-evidence.md) for each draft or open layer. Refresh affected reports after syncing or restacking and verify before merging.

# gh-stack (agent CLI)

Official extension: https://github.com/github/gh-stack · Docs: https://gh.io/stacks

```bash
gh extension install github/gh-stack
# or upgrade: gh extension upgrade stack
```

Repo setup also installs it via `scripts/agent/setup-tools.sh` (common layer) and sets:

```bash
git config --local rerere.enabled true
git config --local remote.pushDefault origin
```

## Model

```text
main (trunk)
 └── bottom-layer   → PR base: main
  └── mid-layer     → PR base: bottom-layer
   └── top-layer    → PR base: mid-layer
```

Bottom = closest to trunk. `up` moves away from trunk; `down` toward it.

Give each layer one independently testable purpose and at most one workspace
package. Open a PR per layer. Link the chain and review against the direct
parent. Keep the lower layers compatible with existing consumers. Use as many
layers as the dependency chain requires. The number of unmerged PRs in a
session is unrestricted.

Trunk CI runs once per stack, on its ready top layer, and validates the whole
stack against `main`; validate lower layers locally. Land it with `pnpm run stack:land -- --apply` (preview without
`--apply`): it asks GitHub to merge the top ready layer with its stack, the
same call `gh stack merge` makes, so the layers merge downward and the
merge queue takes the `main`-based PR as one unit. Never retarget layers to `main` or land them one at a time.

## Non-interactive rules (never hang)

| Always | Never |
|---|---|
| `gh stack init <branches...>` | bare `gh stack init` |
| `gh stack add <branch>` | bare `gh stack add` |
| `gh pr create --base <parent> --head <layer> --title <title> --body <body>` | opening only a combined top PR |
| `gh stack view --json` | `view` / `view --short` |
| `gh stack checkout <pr\|url\|branch\|stack#>` | bare `checkout` |
| `pnpm run stack:land -- --apply` | retargeting layers to `main` / landing one layer at a time / `--rebase` |
| `git merge <parent>` on pushed layers | `gh stack rebase` / `gh stack sync` on pushed layers, force-push |

If local vs remote stack compositions conflict on checkout: `gh stack unstack --local` then retry checkout.

## Quick commands

```bash
gh stack init sdlc/feat-01-schema
# commits on layer...
gh stack add sdlc/feat-02-impl
# commits...
gh stack view --json
gh stack sync                      # unpushed local layers only
gh stack rebase --upstack          # after mid-stack fix, unpushed layers only
gh stack rebase --continue         # after resolving conflicts
git merge origin/main              # update the layer targeting main
gh stack top | bottom | up | down | trunk
```

## Agent workflow snippets

**Create stack**

```bash
gh stack init layer-a
git add -p && git commit -s -m "feat(core): add contract"
gh stack add layer-b
git add -p && HOBO_ARCHITECTURE_BASE=layer-a git commit -s -m "feat(sdk): expose contract"
pnpm agent:check -- --base=layer-a
git push -u origin layer-a layer-b
gh pr create --base main --head layer-a --title "feat(core): add contract" --body "…"
gh pr create --base layer-a --head layer-b --title "feat(sdk): expose contract" --body "…"
```

**Fix lower layer while on upper**

```bash
gh stack checkout layer-a
# fix + commit
git push
gh stack checkout layer-b
HOBO_ARCHITECTURE_BASE=layer-a git merge layer-a
# unpushed layers only: gh stack rebase --upstack
git push
```

**Parse status**

```bash
gh stack view --json | jq -r '.branches[] | "\(.name) \(.pr.number // "-") \(.pr.state // "none") merged=\(.isMerged)"'
```

## Exit codes

| Code | Meaning | Action |
|---|---|---|
| 0 | ok | continue |
| 2 | not in a stack | `init` / `checkout` first |
| 3 | rebase conflict | resolve, `git add`, `rebase --continue` or `--abort` |
| 6 | branch in multiple stacks | checkout non-shared branch |
| 9 | stacks not enabled on repo | push branches and create the same PR chain with explicit bases |
| 4 | GitHub API | check `gh auth status` |

## HoBo integration

The **parent agent** running `sdlc` owns the stack, review of each layer,
comment resolution, check repairs and landing the stack as one unit.
**Subagents** only commit incrementally on their assigned layer branch. See:

- `.agents/skills/sdlc/SKILL.md`

Do not use interactive `gh stack modify` from agents; restructure via `unstack` + re-`init` with
explicit branch lists when needed.
