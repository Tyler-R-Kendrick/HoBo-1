# Auth adapter contract

An identity provider exports an `AuthAdapterDescriptor` with its stable ID, hosting mode, required capability ports and claims mapping version. Hosts can compare a descriptor against the capabilities available in a Station.

```ts
import { AUTH_ADAPTER_CONTRACT, type AuthAdapterDescriptor } from "@hobo/identity-auth-adapter-contract";

export const issuer = {
  contract: AUTH_ADAPTER_CONTRACT,
  id: "workspace-issuer",
  displayName: "Workspace issuer",
  hosting: "self-hosted",
  requiredPorts: ["hobo:http"],
  claimsMappingVersion: "workspace-claims/v1",
  supportsOrganizations: false,
} satisfies AuthAdapterDescriptor;
```

The `@hobo/identity-auth-adapter-contract/json` entrypoint re-exports
`@hobo/core/json`.
