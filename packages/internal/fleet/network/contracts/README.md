# Fleet network contracts

The [managed DNS Pact](managed-dns.pact.json) specifies the result of reconciling a tenant gateway through an injected DNS provider. The [consumer test](../test/network.test.ts) replays the request, checks the resulting record, and verifies tenant isolation.
