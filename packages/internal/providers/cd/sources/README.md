# HoBo CD source adapters

Install `sourceAdapterFactories` in the CD host's factory overrides to authenticate repository notifications and query external metrics during verification. Webhooks schedule a poll for matching subscriptions. Polls verify the artifact before recording Freight.

The exported `webhookReceivers` handle GitHub, GitLab, Bitbucket, Gitea, Forgejo, Harbor, Docker Hub, GHCR, ECR, and Artifact Registry. The core supplies the CloudEvents receiver. Each named receiver resolves its credential at `webhook/<receiver>` with scope `cd:source:nudge`.

Use `healthSourceIds` with the verification query's `sourceRef` to select Prometheus, Datadog, New Relic, or CloudWatch. Older numbered source fields continue to select the same adapters. The CLI installs the shipped adapters for both CD and CI relay.
