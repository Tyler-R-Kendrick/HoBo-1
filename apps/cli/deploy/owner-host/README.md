# Operate the Bitwarden owner host

Use one trusted Linux machine with systemd, a stable HTTPS origin and the
[existing owner profile](../../README.md#reuse-bitwarden-for-vercel-relay-delivery).
Keep the owner process running across terminal disconnects. A service restart
does not prove that a vault session or production grant is still valid.

## Installation

1. Match the existing non-root account, canonical relay directory, HoBo home,
   delivery journal and OS credential backend. Check for an active host before
   enabling the unit. Reconnect to it if present. The sample assumes account
   `hobo-owner` with home `/var/lib/hobo-owner`, Node 24 at `/usr/bin/node`
   and a verified checkout at `/srv/hobo`. Adjust the unit to the existing
   paths and user before installing. Keep the same absolute path across
   upgrades. Preserve any existing nondefault `HOBO_HOME` with a nonsecret
   service override and include its state directory in `ReadWritePaths`.
   Keep the home private (0700). Precreate the relay's private `.hobo`
   directory if needed. Keep program files read-only.
2. Build the CLI and relay at the same reviewed revision with their runtime
   dependencies. Verify the built service entry point, Node path and the
   account's access to its existing credential backend in a noninteractive
   service context. Never put client secrets, access tokens or vault contents
   in the unit, its environment, the binding or a deployment artifact.
3. Use a dedicated group `hobo-reader` shared only with the trusted local TLS
   proxy. Give the service read access to a root-managed, nonsecret
   `/etc/hobo-owner/binding.json`. Use the exact existing Vercel team and
   project metadata. Match the [Bitwarden binding](../../../relay/CONFIG-SERVICE.md#bitwarden-through-an-owner-operated-reader)
   with these fields only.

   | Field | Value |
   | --- | --- |
   | `kind` | `bitwarden-oidc` |
   | `endpoint` | Canonical HTTPS reader origin without path or trailing slash |
   | `vercelTeamId`, `vercelTeamSlug` | Vercel team ID and slug |
   | `vercelProjectId`, `vercelProjectName` | Relay project ID and name |
   | `environment` | `production` |

4. Install the reviewed unit as a system administrator from its directory.

   ```sh
   systemd-analyze verify hobo-owner.service
   install -o root -g root -m 0644 hobo-owner.service /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now hobo-owner.service
   systemctl is-active hobo-owner.service
   stat -c '%a %U %G %n' /run/hobo-owner /run/hobo-owner/*.sock
   ```

## Access and qualification

The runtime directory must be 0710. Fail closed on unexpected ownership or
permissions. Expose only the exact `GET /v1/hobo/relay-config` route on the
configured TLS origin through `/run/hobo-owner/reader.sock` (0660). Preserve
the authorization header. Reject other hosts, paths, methods and query
strings. Disable caching, request and response logging, buffering to disk,
tracing and automatic retries. An unauthenticated request must return no
configuration. Never send a test token to the proxy.

Only the owner account may connect a local MCP client to
`/run/hobo-owner/control.sock` (0600) using newline-delimited stdio framing.
Never proxy this socket. Reconnect after disconnect and inspect the existing
CI owner session with `doctor`. Check the selected Bitwarden store and run
`can-deploy` in the canonical relay directory. A missing session or unreadable
store requires reconciliation with the original profile and credential backend.
Do not start another login or switch providers automatically.

Use HoBo's prebuilt preview and promote the verified receipt through the same
owner session. Confirm the deployment record, expected serving revision,
readiness and an authenticated read-only MCP operation. Check that the staged
deployment cannot read the production configuration before authorization.

## Recovery

The unit keeps the completed deployment ID and authentication tag in
`/var/lib/hobo-owner-grants/production.json` with mode 0600. HoBo checks
the canonical project, selection revision, Bitwarden organization, project or
collection, credential source and Vercel binding before restoring the grant.
Keep this directory private. Never copy a receipt to a new account or roll
it back independently. A missing or unverified receipt leaves the reader
unavailable. Prefer the existing matching paired selection, then use the
existing Bitwarden locator if no pairing is active. HoBo does not start a
new login from the service. Workload tokens must be issued after service
startup, so request a fresh token after restart.

Stop new dispatches before maintenance. Check the journal for pending operations
and reconcile them with Vercel before retrying. Preserve the profile and journal.
After a crash or reboot check the service, socket permissions and owner session
again. Require the verified production grant to be restored or re-promote through
the approved delivery flow. Never infer a grant from an incoming request. If
recovery fails, restore the previous reviewed build and unit at the same paths,
reload systemd and repeat qualification. Keep the reader available until the
dependent relay has moved off it. For retirement revoke its access, remove the
proxy route and disable the unit with `systemctl disable --now hobo-owner.service`.
