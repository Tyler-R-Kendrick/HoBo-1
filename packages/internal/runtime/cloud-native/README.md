# `@hobo/runtime-cloud-native`

A Camp running `componentHost=cloud-native` can use an installed provider’s private request handlers. Supply the provider objects when creating the runtime and select one by its registered ID. The default runtime serves in-process handlers through its local mock.

```ts
import { createCloudNativeRuntimeHost } from "@hobo/runtime-cloud-native";
import { workshop } from "./workshop-provider.js";

const host = createCloudNativeRuntimeHost({
  providers: [workshop],
  defaultProvider: workshop.id,
});
await host.ensure({ hoboHome });
```

Each provider implements the shared `CloudNativeHostProvider` contract. Its `ensure` reports availability and its `servePrivate` returns a request handler per resource plus the isolation details. The runtime rejects duplicate registrations and refuses to serve an unregistered provider. A credential gate on the selected provider leaves the host unready.

The local mock applies each session's Bindle env to `process.env` while the
session is open. When sessions overlap, a key takes the value of the most
recently opened session that is still open, whatever order they close in.
Once every session has closed, `process.env` holds its original values again.
