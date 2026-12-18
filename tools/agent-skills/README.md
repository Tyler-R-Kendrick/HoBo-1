# @hobo/agent-skills

The mirrored `.agents/skills` tree as a **distributable module**
: a typed skills manifest (name / description / entry
per skill), strict frontmatter parsing, and a conformance check every skill
must pass. Distribution rides Registry listings the same way Resource Packs
do — the manifest in
[`data-models/agent_skills.proto`](./data-models/agent_skills.proto) is what
a listing serves (boundary fixtured in
[`contracts/pacts/agent-skills-manifest.pact.json`](./contracts/pacts/agent-skills-manifest.pact.json)).

- `parseSkillFrontmatter(markdown)` — parse, don't validate: the SKILL.md
  YAML frontmatter lowers onto parsed derived types (`SkillManifestEntry`)
  or throws a typed `SkillParseError`; missing/empty name or description and
  malformed single- or double-quoted scalars never survive. Single-quoted
  scalars must consume the whole value and may contain quotes only as doubled
  escapes.
- `loadSkillsManifest(root)` — scans a skills tree (one directory per
  skill, each with a `SKILL.md`) into a `SkillsManifest`, deterministically
  sorted by name. A directory with a `VERIFY.md` and no `SKILL.md` is a
  formal verification check that the `formal-verification` skill indexes,
  not a skill, so both the manifest and the conformance gate skip it; any
  other directory without a `SKILL.md` is still a `missing-skill-md` issue.
- `checkSkillsConformance(root, options?)` — the bundle gate: every skill
  directory parses, no duplicate names, entry paths exist. Every skill is held
  to the repository's own frontmatter rules by default: only Agent Skills
  fields this repo controls, name equal to the folder, and `metadata` as a map
  of decoded, non-empty string values. Passing `strictSkillNames` narrows the
  strict set (`discoverHoboOwnedSkillNames` derives it from every skill
  directory with a `SKILL.md`, excluding only the reviewed vendored-name
  allowlist in `src/index.ts` when that name also appears in
  `skills-lock.json`). Unrecognized non-comment top-level YAML lines fail
  closed instead of being ignored.
  `skillsLockExemptionIssues` rejects a lock entry for any unapproved in-tree
  skill, regardless of its declared source, so lock metadata cannot re-label
  repo-owned, forked, or copied content as vendored. GitHub shorthand, HTTP(S),
  `github:`, and SSH/SCP source spellings normalize to exactly one owner and
  repository; missing, malformed, ambiguous, and non-HoBo sources still fail
  closed. Any normalized `Hobo-Labs/HoBo` source reports the repo-skill
  exemption violation. The portable `hobo-setup` and `hobo-deploy` set is always
  excluded from locking, and callers can add repo-authored names through
  `neverLockSkillNames`.
  The repo's `skills:mirror-check` keeps every `.claude/skills` entry a
  symlink to its `.agents/skills` source; this check layers the per-skill
  contract on top.

For portable installation outside this repository, [`apps/agent-plugin`](../../apps/agent-plugin)
packages the HoBo MCP server plus the `hobo-setup` and `hobo-deploy` skills
as an Agent Plugins 1.0.0 plugin (`pnpm run agent-plugin:build` produces its
bundled server; `pnpm run agent-plugin:check` builds `@hobo/agent-skills`
before gating manifest, wiring, and skill sync against the vendored 1.0.0
schemas).

This package emits no events: skills are static content. In the platform's
command → event pipeline, a Registry import is the command and the
Registry's actors append `registry.BundleImported` facts to the event
store; materialized views / projections (with snapshots feeding read
stores) list installed bundles — this package supplies only the parsed
manifest those flows consume.

The portable plugin mirror check uses the same parser and HoBo-owned
frontmatter rules as the repository skill gate. The package agent docs
describe canonical CLI and MCP operations. The website `llms.txt` and
`llms-full.txt` index public documentation pages.
