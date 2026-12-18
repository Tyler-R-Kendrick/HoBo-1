# Sign-in contracts

The Fleet sign-in adapter reads an enrolled issuer’s OpenID discovery document. The Pact replay checks the HTTP request, refuses an issuer mismatch and verifies that the authorization URL binds the original state, nonce and PKCE challenge. [Discovery interaction](./oidc-discovery.pact.json) · [Adapter replay](../test/signin/discovery-pact.test.ts)
