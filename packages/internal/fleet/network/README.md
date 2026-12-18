# @hobo/fleet-network

Use this package to compose a fleet with your own overlay network and DNS provider. Supply the overlay and DNS provider IDs in configuration, pass an implementation of the corresponding `@hobo/core` port, and list the gateway DNS suffixes you trust in `dns.public.allowedGatewaySuffixes`. The DNS manager refuses to publish an endpoint outside that set.

The `@hobo/fleet-network/json` entrypoint re-exports `@hobo/core/json`.

## Billing period retries

Within an aggregator instance, closing the same tenant and period returns its
original invoice snapshot. Concurrent charge calls share one provider attempt;
after a provider failure or thrown error, the next call retries that invoice
with the same ID. Successful or pending results are reused for that instance.
The billing period is keyed by its start and end exactly as supplied by the
caller. Later usage for a closed period belongs in a separately reviewed
correction.

The in-process metering suite checks failed attempts, concurrent retries, and
late usage. Live provider settlement and a durable hosted billing workflow
across restarts remain tracked in [HOBO-858](https://linear.app/quickdeploy-ai/issue/HOBO-858/meter-usage-and-bill-customers-for-the-hosted-product).

## Secretless leases

A secretless lease belongs to the tenant and workload it was opened for.
`mediate`, `renewLease` and `closeLease` take the lease ID and the caller as a
`LeaseHolder`. A caller with a different tenant or workload is refused, even
when it knows the lease ID. Renewal never extends a lease past
`maxLeaseLifetimeSeconds` from when it was opened (four lease TTLs unless
set), so a lease cannot be kept alive forever.
