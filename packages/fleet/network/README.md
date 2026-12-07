# @hobo/fleet-network

Use this package to compose a fleet with your own overlay network and DNS provider. Supply the overlay and DNS provider IDs in configuration, pass an implementation of the corresponding `@hobo/core` port, and list the gateway DNS suffixes you trust in `dns.public.allowedGatewaySuffixes`. The DNS manager refuses to publish an endpoint outside that set.

The `@hobo/fleet-network/json` entrypoint re-exports `@hobo/core/json`.
