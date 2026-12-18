# @hobo/app-build

The application build engine accepts a project directory, target runtime and
source date epoch. It verifies generated output, prepares Node application
artifacts or declared services, and writes the build manifest. The output
contracts live in `data-models/`. The published commands SDK bundles this
private workspace. Manifest JSON is written with sorted keys into
null-prototype records, so a key named `__proto__` is kept as data.

The commands package owns argument parsing, exit codes, remediation and
deployment handoff. Its loader uses the same project path checks and source
snapshots as the build engine. Codegen owns the compiler and generated tree.

## Verification

Build tests exercise manifest parsing, container output, the componentizer
contract and the real WebAssembly build. The real toolchain passes process
streams to Wizer, so Vitest uses its fork pool for this workspace. The test
calls `runBuild` directly and verifies the bytes and digest on disk.

A build first recovers pending writes. A missing required TypeScript imprint
manifest is sufficient evidence of drift. When the manifest exists the engine
regenerates and compares the outputs. Custom engines always use the full
comparison. The CLI's `codegen --check` retains the complete drift report.
