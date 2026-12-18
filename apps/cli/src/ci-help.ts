export const CI_HELP = `HoBo CI

Usage:
  hobo ci [global flags]
  hobo ci up|down|plan [--what-if] [--mode incremental|complete] [--project <dir>]
                                   Converge the CI project (same engine as hobo up/down/plan)
  hobo ci enable [--remote <name>] [--relay <https-origin>]
  hobo ci connect                  Alias of enable
  hobo ci connect github           Register, authorize and install the GitHub App
  hobo ci connect agent37          Preview or configure a disabled Agent37 pool
                                   [--environment <name>] [--pool-settings <file>] [--dry-run]
  hobo ci connect <provider>       Add a runner integration: blacksmith, depot, jog (usejog), boat
  hobo ci github import-key        Import or rotate a self-hosted GitHub App key
  hobo ci github key-status        Check the self-hosted App key configuration
  hobo ci app create               Create the hosted relay's GitHub App; credentials go straight to the secrets manager
                                   (--via-workflow: the deploy workflow converts the code over GitHub OIDC)
  hobo ci app deposit              In that workflow: convert HOBO_APP_MANIFEST_CODE and store the credentials
  hobo ci list|ls                  List GitHub Actions runs
  hobo ci inspect [run]            Inspect a run
  hobo ci logs [run]               Read run logs
  hobo ci grep <text>              Search recent run logs
  hobo ci rerun [run]              Retry a completed run
  hobo ci init                     Show which workflow jobs can move to the fleet; --apply rewrites their runs-on
                                   (see init options)
  hobo ci signals                  Where recent runs lost time or money: waits, flaky and short jobs, extra runs
  hobo ci diagnose [run]           Why a run's jobs failed, and whether a re-run is likely to help
  hobo ci route                    Answer one relay job against the runner order and show the walk
                                   (see route options)
  hobo ci machine status [<id>]    Connected machines: online, paused, busy slots, sharing
  hobo ci machine pause <id>       Take no new jobs on a machine; running jobs finish (resume undoes it)
  hobo ci machine share <id> <who> Take jobs for only_me or anyone who may read the repository
  hobo ci machine remove <id>      Forget a machine and its key at once
  hobo ci machine connect --repo <owner/name>
                                   Run jobs routed to this computer, each in a fresh container; Ctrl-C drains
  hobo ci status                  Inspect the relay connection
  hobo ci provider-health          Hosted runner types the relay stopped routing to; clear <provider> <label> lets one through
  hobo ci activity                 Each relay job from the relay's journal: where it ran and why (--since, --runner, --outcome)
  hobo ci usage                    Billed minutes, short jobs, minutes kept off GitHub and the included minutes left (--source github)
  hobo ci performance              Workflow, job and runner times against ubuntu-latest, and the signals by slice and day
  hobo ci serve                   Host the CI relay locally (see serve options)
  hobo ci deploy                  Deliver the hosted relay to Vercel (see deploy options)
  hobo ci secret-store plan       Choose the relay's config/secret store for this deployment
  hobo ci secret-store provision  Provision it and hand it to the owner by claim (hobo claim open)
  hobo ci secret-store connect    Record an Infisical the owner connected by hand (OIDC Auth)
  hobo ci secret-store verify     Sign in as each identity it can here; pass/fail by name
  hobo ci fleet status            List the CI fleet's Hostinger VPS (id, hostname, state, plan)
  hobo ci fleet restart|start <vm> Restart or start an owned VPS by id or hostname; never buys one
                                   (token: owner://HOSTINGER_API_TOKEN via choose_secret_store)
  hobo ci fleet caches             Plan (--plan), apply (--apply) or report (--status) the ARC scale sets'
                                   node pnpm store and image cache; --prewarm <sha> fetches that lockfile
                                   (kubeconfig: owner://<CONNECTION_REF>_KUBECONFIG via choose_secret_store)

Role: delivery
Status: implemented in this composition

Running hobo ci without a subcommand shows help. connect and enable share the
repository setup flow. A sole Git remote supplies the repository automatically;
use --remote when the repository has several remotes.
connect github runs the interactive hosted App ceremony before repository setup.

Connection options:
  --remote <name>              Select the Git remote
  --repo <owner/repository>    Select a GitHub repository explicitly
  --relay <https-origin>      Select the HoBo CI relay
  --installation-id <id>      Select an installed GitHub App
  --accept-all-matching-jobs  Allow isolated runners for matching repository jobs
  -y, --yes                   Skip the connection confirmation
  --non-interactive           Never prompt (enable also requires --yes)

Self-hosted App key import (hobo ci github import-key):
  --app-id <id>               GitHub App ID
  --key-file <path>           Read the App private key from a file
  --webhook-secret-file <path> Read the webhook secret from a file
  --home <path>               Private HoBo home outside the repository

Hosted App creation (hobo ci app create):
  --relay <https-origin>      The hosted relay's public URL
  --owner-id <id>             Your numeric GitHub user id (gh api user --jq .id)
  --name <name>               App name (default: HoBo CI)
  -y, --yes                   Replace App credentials already in the config service
  Reads INFISICAL_PROJECT_ID, INFISICAL_ENVIRONMENT, INFISICAL_SECRET_PATH and
  INFISICAL_UNIVERSAL_AUTH_CLIENT_ID/_SECRET (or INFISICAL_TOKEN) from the environment.

Integration options (hobo ci connect <provider>):
  --auth <method>             github-app | oidc | device | secret-ref (default: safest supported)
  --runs-on <label>           Runner label (repeatable)
  --org <github-org>          GitHub organization the provider app is installed on
  --project-id <id>           Depot project for OIDC trust relationships
  --secret-ref <ref>          owner://NAME in the owner's store (a reference, never a value)
  --id <name>                 Integration id (default: provider)
  --config <path>             Alternate ci.json path
  --dry-run                   Print the entry without writing
  --launch                    Run the provider CLI ceremony (boat ci connect)

Serve options (hobo ci serve):
  --environment <name>        CI profile from .hobo/ci.json (default + overrides)
  --config <path>             Alternate ci.json path
  --host <address>            Bind address (default 127.0.0.1; use 0.0.0.0 for containers)
  --port <number>             Listen port (independent of public origin behind a proxy)
  --origin, --base-url, --url, --endpoint <origin>
                              Public HTTPS origin for webhooks and runner callbacks
  --trust-proxy               Honor X-Forwarded-Proto from a TLS-terminating reverse proxy
  --admission push|pull       Webhook push vs GitHub poll admission
  --installation-id <id>      Required for pull admission polling
  --allow-insecure            Allow non-loopback HTTP without TLS
  --with-worker               Start isolated-container worker (needs DATABASE_URL)
  --print-config              Print resolved config (secrets redacted) and exit
  --db <path>                 SQLite relay store path
  --engine <name>             Serve only this engine (repeatable; default: profile + repo inventory)
  --home <path>               HOBO_HOME for serve state (credentials, db)

Deploy options (hobo ci deploy; run in the relay's project directory, or pass --cwd):
  --repo <owner/repository>   The repository containing the source
  --ref <branch|tag|sha>      The git ref to deploy
  --sha <commit>              Pin the full commit sha the ref names
  --project <name>            The Vercel project
  --target preview|production Deployment target (default: preview; managed defaults to production)
  --team <team_id>            Vercel team id (default: VERCEL_TEAM_ID)
  --set <NAME=value>          Non-secret setting to apply first (repeatable); secrets are refused
  --root-directory <dir>      Project root directory to save on the project
  --create-project            Create the project when Vercel has none by that name
  --build git|prebuilt        git (default; preview only) or prebuilt: HoBo builds --sha once
                              with the store binding bundled from the owner's store session,
                              then promotes that build. Production needs prebuilt
                              (HOBO_CI_DEPLOY_PRODUCTION_NEEDS_PREBUILT)
  --dry-run                   Print what would be sent; reads no token, sends nothing
                              A real run reads the deploy credential from its trusted
                              vault or the isolated secret-store project, not the environment,
                              and the team and the config service's coordinates from the
                              owner's store session (HoBo MCP's choose_secret_store);
                              without one it stops with HOBO_CI_SECRET_STORE_SESSION_REQUIRED.
  --managed                   Deliver --sha through HoBo CD: upload the pinned workspace,
                              verify preview, stage production, check its public health,
                              and attempt rollback on failure. No Git connection is needed.
                              Use --target preview for a preview-only delivery.
  --adopt                     Optional: adopt a deployment Vercel's Git integration
                              made of --sha (takes --sha, --repo, --ref only). Reads
                              GitHub's Deployments API with GITHUB_TOKEN, never a Vercel
                              token; verifies preview by its deployment record (READY,
                              that commit) and production at HOBO_CI_RELAY_URL or the
                              Yard's productionOrigin: /healthz must name the commit,
                              /readyz must answer 200. Creates or changes nothing on Vercel.

Secret store options (hobo ci secret-store plan|provision; ADR-0179 amendment):
  --auth-md <origin>          A store that may publish auth.md (repeatable)
  --fleet-host <origin>       A fresh Infisical the Yard placed on a compute fleet host
  --owner-email <address>     The admin a self-hosted store's claim hands over
  --team <team_id>            Vercel team id the relay's identity trusts
  --vercel-team-slug <slug>   Vercel team slug (the OIDC issuer's path)
  --vercel-project-id <id>    The relay's Vercel project id (prj_...)
  --allow-designed            Route to a store the relay cannot read yet
  Writes the coordinates to the owner's secret store, never the repository; never prints
  them or a claim link.
Connect options (hobo ci secret-store connect; the owner's private store coordinates,
typed by the owner in their own terminal, written to their store, never shown):
  --project-id <id>           The relay's Infisical project (folder /hobo-ci-relay)
  --deploy-project-id <id>    The deploy credential's project (VERCEL_TOKEN at /)
  --relay-identity-id <id>    hobo-ci-relay (OIDC Auth, Vercel)
  --deploy-identity-id <id>   hobo-ci-deploy (OIDC Auth, GitHub Actions)
  --team <team_id>            The Vercel team the relay's identity trusts
  --site-url <origin>         Infisical origin (default https://app.infisical.com)
  --yes                       Replace the binding in the owner's store

Init options (hobo ci init; reads and edits .github/workflows, commits nothing):
  --plan                        Show each job: ready, already on the fleet, or skipped and why (default)
  --apply <jobs>                Rewrite runs-on for these jobs: job, file:job or all (repeatable,
                                comma-separated); the old label is kept as a trailing comment
  --fleet-label <label>         The label to write (default: hobo)
  --include-secret-jobs         Also move jobs that use secrets, an environment or an OIDC token

Route options (hobo ci route; reads runnerOrder in .hobo/ci.json, contacts nothing):
  --fleet, --machine, --github <label>   The label the job would ask that runner type for
  --blacksmith, --depot, --namespace, --warpbuild, --ubicloud, --boat, --runs-on <label>
                                A hosted provider's label; "auto" asks for the order's size
                                (no runner-type flag at all: any type, at that size)
  --public                      The repository is public (machines never take it)
  --fork                        The run's head is a fork
  --event <name>                The GitHub event (default: push)
  --facts <file.json>           What is true now: fleet {enabled,taking,isolated}, machines,
                                minutes {usedMinutes,includedMinutes,burnPerHour}, spendUsd,
                                unhealthy, publicOptIn, first, retry. Without it the fleet
                                and machines are absent and no limit is measured.
  Exits non-zero with HOBO_CI_NO_RUNNER and the reason when nothing can take the job.

Run options:
  --git-branch, --branch <name>  Filter list/grep by branch
  --all-branches                Search list/grep across branches
  --commit <sha>                Filter list by commit
  --status <status>             Filter list/grep: queued, running, succeeded,
                                failed or skipped
  --limit <count>               List runs (1-100) or log tasks (1-25)
  --attempt <number>            Select an inspect/logs run attempt
  --wait                        Wait for inspect/rerun completion
  --failed                      Read failed job logs only
  --task <name>                 Select an exact job name for logs (repeatable)
  --grep <text>                 Filter log lines by text
  --runs <count>                Search this many recent runs with grep (1-50)
                                For signals: read this many recent runs (1-100, default 50)

--follow, --level and --next are unsupported. GitHub Actions logs are
unstructured; use --grep for text filtering.

Use runs-on: hobo in a GitHub Actions workflow, then push a commit.
Authentication: owner://HOBO_CI_ACCOUNT_TOKEN from the owner's store session
(HoBo MCP choose_secret_store); no token file or environment variable is read.
Relay selection: --relay or HOBO_CI_RELAY_URL on first connection. Run commands
read GitHub with installation tokens of HoBo's GitHub App (hobo ci app create)
minted from the owner's store session. Credentials are never written to the
repository. Use --json, --format json or -F json for machine-readable output.
HoBo runs existing Actions workflows; Vercel's Turbo task tags and invocation
IDs do not apply.
`;
