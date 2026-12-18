# `@hobo/runtime-oci`

Camp **component host** for `componentHost=oci`.

1. Accept prebuilt wasi:http `.wasm` (composition root builds via `@hobo/runtime-wasm`)
2. Pack as local **OCI** layout under `$HOBO_HOME/oci`
3. Schedule on **Kubernetes** via a real, minimal **kubectl transport**

`ensureKubectlBinary` keeps the pinned kubectl in `tools/` under the `hoboHome` it is
given, else under the HoBo home its environment resolves to (`resolveHoboHome` from
`@hobo/core/hobo-home`). It has no temp-directory fallback.

Each resource gets a DNS-1123 Kubernetes name. Two resources that map to the
same name are refused, and whatever was already scheduled is rolled back. The handler forwards
the request body of every method except `GET` and `HEAD`. When kubectl is
missing, `ensureKubectlBinary` downloads the pinned release and installs it
only if its sha256 matches `PINNED_KUBECTL_SHA256` for the platform.

## Kubectl transport (PACT boundary)

All cluster I/O goes through `KubectlTransport` — an HTTP-shaped port matching
`@hobo/testing-contract-harness` `PactRequest` / `PactResponse`:

| Path | Role |
|------|------|
| `POST /kubectl/version` | client version probe |
| `POST /kubectl/cluster-info` | cluster reachability |
| `POST /kubectl/namespace/ensure` | ensure namespace |
| `POST /kubectl/apply` | apply manifests |
| `POST /kubectl/rollout-status` | wait for deployment |
| `POST /kubectl/port-forward` | open port-forward |
| `POST /kubectl/http-proxy` | mesh HTTP hop |
| `DELETE /kubectl/resources` | delete deployment+service |

- **Production:** `createProcessKubectlTransport()` shells out to `kubectl`.
  The read probes (`version`, `cluster-info`) are bounded by `probeTimeoutMs`
  (default 4 s; `cluster-info` also passes `--request-timeout`), so an
  unreachable cluster answers 503 instead of waiting out kubectl's discovery
  retries; write paths keep a 120 s limit
- **Tests:** `createMockProviderFromPact(pact)` from the kubectl-cluster contract

There is **no shell kubectl shim** and **no in-memory fake client class**.

```ts
import {
  createOciRuntimeHost,
  createKubectlKubernetesClient,
} from "@hobo/runtime-oci";
import { createMockProviderFromPact, loadPactDirectory } from "@hobo/testing-contract-harness";

// production
const host = createOciRuntimeHost();

// tests
const [pact] = await loadPactDirectory("contracts/pacts");
const k8s = createKubectlKubernetesClient({
  transport: createMockProviderFromPact(pact),
});
```

Contracts: `contracts/pacts/kubectl-cluster.pact.json`, `contracts/pacts/runtime-oci-host.pact.json`.

The process-transport tests run stand-in `kubectl` scripts as real children, and a
`port-forward` stand-in stays alive as kubectl's does. Each stand-in starts with
`standInPreamble` (`test/stand-in-children.ts`), which records its pid and exits once its
parent is gone; the test file's `afterEach` calls `reapStandIns` and fails if a child
is still running.

## Env

| Variable | Role |
|----------|------|
| `HOBO_KUBECTL_BIN` | kubectl binary (process transport) |
| `KUBECONFIG` | cluster config |
| `HOBO_OCI_RUNTIME_IMAGE` | pullable image for Deployments (build [`deploy/Dockerfile`](deploy/Dockerfile)) |
