# @hobo/codegen

This private workspace owns application code generation, TypeScript project
discovery, trainable discovery, generated declarations and safe output updates.
It also owns the project_codegen Protobuf and CUE contracts. Its inputs are
project files and an optional engine. It has no dependency on a CLI process,
a command parser or a deployment provider.

Use `runCodegen({ projectRoot, check: false })` to write generated artifacts.
With `check: true`, the same engine compares the current tree with its expected
output and raises `HOBO_CODEGEN_DRIFT` on a mismatch. Contract examples merged
from schema variants keep only own keys, so an inherited name such as
`constructor` is never read into an example. The build freshness gate
and stub command can also select the engine directly.

The CLI adapters, argument validation, exit codes and user-facing output live
in [@hobo/commands](../commands/README.md). The published commands SDK bundles
the engine and retains its existing codegen exports. Consumers install the
commands SDK without a separate codegen package.

Engine and generated-application tests live here. Tests that invoke CLI verbs
stay with commands. The local CLI contract exercises clean and stale output
through the same entry point the adapter calls.
