# Freight webhook receivers

Post a notification to `.../nudge/<receiver>`. The core supplies a CloudEvents receiver. The host registers additional receivers through `webhookReceivers`. Each adapter has an ID, an authentication function and a function that returns repository keys from a verified payload.

The dispatcher resolves `webhook/<receiver>` under scope `cd:source:nudge`, authenticates the raw body, and parses the payload only after authentication succeeds. A matching key schedules a poll. The poll verifies the artifact before recording Freight.

| Status | Meaning |
| --- | --- |
| 202 | The response lists the scheduled sources. An empty list means no subscription matched. |
| 400 | Authenticated body contains invalid JSON. |
| 401 | The credential was missing or the sender failed authentication. |
| 404 | This host has no receiver at the requested path. |
| 405 | The request requires POST. |
| 413 | Body exceeds 1 MiB. |

[Shipped receiver IDs, credentials and payloads](../../../../../providers/cd/sources/WEBHOOKS.md)
