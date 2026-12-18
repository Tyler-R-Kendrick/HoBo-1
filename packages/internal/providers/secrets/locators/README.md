# Provider secret locators

Import `parseSecretRef` from `@hobo/secrets-locators` to validate a locator against the shipped store schemes. To supply your own store, call `parseSecretRef(ref, schemes)` from `@hobo/manifest-bindings` with a map from accepted scheme names to their support for a fragment selector.

## Owner credentials

`@hobo/secrets-locators/owner-credentials` checks that a credential locator has
the `owner://<NAME>` form (`parseOwnerCredentialLocator`) and resolves it through
a caller-supplied resolver (`resolveOwnerCredential`), failing with
`RunnerCredentialError` when the locator is malformed or the value is empty.
