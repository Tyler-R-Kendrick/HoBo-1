---
type: Agent Skill Reference
title: "OptimizeXP AX — token optimization"
description: "Context and output token reduction: progressive disclosure, headroom, RTK, skill size."
tags: [hobo, optimizexp, ax, tokens, headroom, rtk]
timestamp: 2026-07-31T00:00:00Z
---

# AX — token optimization

Token waste is friction (slow, expensive loops) and sometimes uncertainty (lost signal in noise).
Audit **input** (context fed to the model) and **output** (agent verbosity) separately.

## Layers (HoBo)

| Layer | Tool / pattern | What it compresses |
|---|---|---|
| Standing instructions | Progressive disclosure in skills (`references/`) | Skill body size |
| Standing brief | Thin AGENTS.md tables → deep docs | Always-on context |
| Context in | **headroom** MCP / proxy | Tool dumps, logs, files |
| Shell out | **RTK** command proxy + hooks | git/test/pnpm noise |
| Agent out | Concise-output rules in AGENTS.md; no always-on output compressor | Prose fluff |
| Search | tgrep / rg / ast-grep before tests | Avoid huge test logs as discovery |
| Memory | gbrain (opt-in) | Long-term notes — **not** free; egress |

## Goals

- Default path works without cloud embedding  
- Disable paths documented for always-on compressors  
- Measure an always-on compressor with evals before adding it; in December 2026 evals, caveman did not shorten answers and was removed  

## Friction smells

- Skills paste entire procedures into SKILL.md instead of references/  
- `pnpm test` full suite as first tool call  
- MCP tools return multi-MB schemas every turn  
- An always-on directive with no measured saving or disable instructions  

## Uncertainty smells

- Compressed shell output drops the only error line (RTK misconfig)  
- headroom compress without retrieve path documented  
- Contradictory “be brief” + “write a novel design doc” rules  

## Optimization moves

1. Skills: thin SKILL.md + branch load (see [agent-skills.md](agent-skills.md)).  
2. AX index progressive load (see [index.md](index.md)).  
3. headroom fail-closed launcher + local-first default ([mcp.md](mcp.md)).  
4. RTK hooks per agent; document `rtk gain`.  
5. Remove always-on directives that evals show do not pay for their context.  
6. agent:check impact scope; success footer without log walls.  

## Evidence

- Before/after token notes optional; prefer **behavioral** evidence: shorter transcripts, fewer tool rounds, same green gates  
- `pnpm run doctor` PATH lines for headroom/rtk  
- Skill mirror check after skill refactors  

## Related

- [model-routing.md](model-routing.md) — do not use a large model to fix token waste from bad discovery  
- [hooks-plugins.md](hooks-plugins.md) — SessionStart load cost  
