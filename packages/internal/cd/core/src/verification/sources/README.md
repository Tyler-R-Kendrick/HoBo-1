# Verification sources

The engine queries each health source by its registered kind. The core supplies HTTP JSON, HoBo metering, and HoBo posture when the host supplies a posture reader. A host can supply additional sources through `CdFactories.createHealthSources`.

For an external source, set the query's `sourceRef` to its imported adapter ID. The engine returns `health-source-unconfigured` if the host has no matching adapter. The request uses the declared HTTPS endpoint and the camp-scoped credential resolver.

[Shipped metric adapters and query formats](../../../../../providers/cd/sources/METRICS.md)
