# Repository scripts

Repository-level automation that does not belong to one workspace package.
A script that serves a single package lives in that package; a standalone tool
with its own modules lives under `tools/`.

| Folder | Holds |
| --- | --- |
| `agent/` | Agent session hooks and policies, MCP launchers, agent tool setup and the agent plugin build. |
| `checks/` | Repository gates and linters run by `package.json` scripts, the pre-commit hook and CI, with their data files. |
| `ci/` | Steps that GitHub Actions workflows and the CI runner image run. |
| `dev/` | Local development: bootstrap, git hooks, the script launcher, test runners and `agent:check`. |
| `lib/` | Modules shared by the other folders. |
| `ops/` | Operator-run verification and acceptance lanes that touch live systems. |
| `release/` | Release and deployment steps. |
| `test/` | Tests for every folder above, one flat directory named after the script under test, plus `fixtures/` and `support/`. |

Scripts read a dynamic key from parsed JSON or YAML as an own property only,
and tests that tamper with a parsed fixture copy it into a null-prototype record
(`withFields` in `test/support/json-overlay.ts`), so a key such as `__proto__`
or `constructor` stays data.

The provider-region test fixture reads the catalog sources directly so tests
using it do not require a separately built cloud catalog package.

Run a script through its `package.json` entry where one exists (`pnpm run <name>`,
or `node --experimental-strip-types scripts/dev/run-script.mts <name>` without pnpm).
