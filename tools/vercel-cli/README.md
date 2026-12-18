# `@hobo/vercel-cli`

Private workspace that pins the Vercel CLI (`vercel` 65.2.0) so a full
workspace install puts it at `tools/vercel-cli/node_modules/.bin/vercel`. It
has no source, exports or scripts.

`relayVercelExecutable` in `apps/cli/src/ci-relay-deploy.ts` picks the Vercel
CLI that `runCiRelayDeploy` uses to build the relay and to provision its
attachments, in this order:

1. the executable named by `HOBO_VERCEL_CLI`;
2. `tools/vercel-cli/node_modules/.bin/vercel`, when it exists in the
   repository root;
3. `vercel` on `PATH`.

To change the CLI version, edit the `vercel` entry in `package.json` and
reinstall.

## Related

- [`apps/cli`](../../apps/cli)
- [`apps/relay`](../../apps/relay), whose README describes the relay
  deployment
- [`@hobo/cloud-vercel`](../../packages/internal/providers/cloud/vercel)
