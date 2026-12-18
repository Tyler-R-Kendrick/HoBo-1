export interface Verb {
	readonly name: string;
	readonly role: string;
	readonly summary: string;
}

export const CANONICAL_VERBS: readonly Verb[] = [
	{
		name: "up",
		role: "lifecycle",
		summary: "Realize the current object graph",
	},
	{ name: "down", role: "lifecycle", summary: "Tear down what up realized" },
	{ name: "dev", role: "local loop", summary: "Run against runtime-local" },
	{
		name: "new",
		role: "local loop",
		summary: "Scaffold a runnable SDK program",
	},
	{
		name: "login",
		role: "identity",
		summary: "Obtain a dev SVID through OIDC",
	},
	{
		name: "connection",
		role: "identity",
		summary:
			"Manage durable Connections (create/authorize/list/get/revoke/rotate)",
	},
	{
		name: "identity",
		role: "identity",
		summary:
			"Inspect migration identity (status/inspect) or manage auth.md agents (agent discover/register/status/claim/poll/token/rotate/revoke)",
	},
	{
		name: "trails",
		role: "migration",
		summary:
			"Observe Trails status/plan/inspect (continuous migration; identity hands-off)",
	},
	{
		name: "access",
		role: "identity",
		summary:
			"Request elevated/cross-env access or break-glass (short-lived capability; audited)",
	},
	{
		name: "feature",
		role: "delivery",
		summary:
			"OpenFeature flags / canary / experiment status (list|eval|set|kill)",
	},
	{
		name: "deploy",
		role: "delivery",
		summary: "Attested continuous delivery status/logs/rollback (secret-free)",
	},
	{
		name: "ci",
		role: "delivery",
		summary:
			"Connect a repository and inspect CI runs (connect/list/inspect); up/down/plan/status converge the CI project",
	},
	{
		name: "cd",
		role: "delivery",
		summary:
			"Converge the CD project (up/down/plan/status) and its provider connections; other subcommands are hobo deploy",
	},
	{
		name: "fleet",
		role: "control plane",
		summary:
			"Enroll devices and run fleet work (login/enroll/run/status/member/fleet/connect/submit/audit/ops)",
	},
	{
		name: "incident",
		role: "delivery",
		summary: "CD failure disposition: A2H handoff or sandboxed self-heal",
	},
	{
		name: "claim",
		role: "identity",
		summary: "Bind an anonymous deployment to an account",
	},
	{
		name: "recipes",
		role: "read-only",
		summary: "List and inspect deployment recipes and their claim terms",
	},
	{
		name: "offer",
		role: "read-only",
		summary: "Compile a deployment offer and its consent requirements",
	},
	{ name: "plan", role: "read-only", summary: "Dry-run the up decision" },
	{
		name: "verify",
		role: "read-only",
		summary: "Run the unified Gatekeeper preflight",
	},
	{
		name: "can-deploy",
		role: "read-only",
		summary: "Diagnose producer/consumer compatibility",
	},
	{
		name: "inspect",
		role: "read-only",
		summary: "Render projections and time-travel views",
	},
	{
		name: "logs",
		role: "read-only",
		summary: "Live-tail Camp runtime streams",
	},
	{
		name: "doctor",
		role: "diagnostics",
		summary: "Report environment and portability hazards",
	},
	{
		name: "messaging",
		role: "diagnostics",
		summary: "Inspect messaging capability and delivery-guarantee readiness",
	},
	{
		name: "codegen",
		role: "authoring",
		summary: "Regenerate checked-in generated clients",
	},
	{
		name: "build",
		role: "authoring",
		summary: "Compile services to wasm components",
	},
	{
		name: "collect",
		role: "authoring",
		summary: "Run resource collection and print manifest IR",
	},
	{
		name: "stub",
		role: "authoring",
		summary: "Run with a contract-backed stub",
	},
	{
		name: "drift",
		role: "diagnostics",
		summary: "Report drift and governed remediation paths",
	},
	{
		name: "add",
		role: "distribution",
		summary: "Install a provider or listing",
	},
	{
		name: "registry",
		role: "distribution",
		summary: "Administer registry artifacts",
	},
	{
		name: "import",
		role: "migration",
		summary: "Adopt existing estate in place",
	},
	{
		name: "generate",
		role: "generation",
		summary: "Request provider generation",
	},
	{
		name: "sandbox",
		role: "test loop",
		summary: "Run a contract-backed isolated lane",
	},
	{
		name: "test",
		role: "test loop",
		summary: "Alias for the sandbox test lane",
	},
	{
		name: "attest",
		role: "governance",
		summary: "Produce signed external evidence exports",
	},
	{
		name: "erase",
		role: "governance",
		summary: "Request crypto-shred erasure",
	},
	{
		name: "broker",
		role: "governance",
		summary: "Resolve placements through the broker (the Conductor)",
	},
	{
		name: "station",
		role: "control plane",
		summary:
			"Station occupancy setup/ops (init/up/status/rails); not a lifecycle verb",
	},
	{
		name: "serve",
		role: "control plane",
		summary: "Serve the local control-plane HTTP and SSE API",
	},
	{
		name: "replay",
		role: "observability",
		summary:
			"Session Replay list/get/open/summarize/retention/doctor (privacy-first; distinct from event-log replay)",
	},
	{
		name: "derivative",
		role: "extensibility",
		summary: "Manage derived HoBo implementations",
	},
	{
		name: "runbook",
		role: "SRE",
		summary: "Execute or replay incident runbooks",
	},
] as const;

export const GLOBAL_FLAGS = [
	"--json",
	"--camp <camp>",
	"--cwd <path>",
	"--verbose",
	"-q",
	"--help",
] as const;

export const verbNames = new Set(CANONICAL_VERBS.map((verb) => verb.name));

export const projectScopedVerbs = new Set(
	CANONICAL_VERBS.map((verb) => verb.name).filter(
		(verb) =>
			![
				"new",
				"doctor",
				"login",

				"ci",
				"cd",
				"fleet",
				"claim",
				"identity",
				"trails",
				"access",
				"feature",
				"add",
				"registry",
				"generate",
				"derivative",
				"broker",
				"station",
				"replay",

				"deploy",
				"incident",
				"serve",
			].includes(verb),
	),
);

export function helpText(): string {
	const verbRows = CANONICAL_VERBS.map(
		(verb) => `  ${verb.name.padEnd(12)}${verb.role.padEnd(14)}${verb.summary}`,
	).join("\n");

	return `HoBo CLI

Usage:
  hobo [global flags] <verb> [args]
  hobo --help
  hobo <verb> --help

Start here:
  hobo doctor             Check local readiness and next steps
  hobo new my-app -t starter.cli.api  Scaffold an offline app
  cd my-app && hobo dev --once

Global flags:
  --json          Emit a machine-readable JSON envelope on stdout
  --camp <camp>   Select the target Camp
  --cwd <path>    Resolve the HoBo project from this directory
  --verbose       Print detailed diagnostics on stderr
  -q              Suppress non-error human output
  --help          Show help

Canonical verbs:
${verbRows}
`;
}

export interface VerbHelpOptions {
	readonly implemented?: boolean;
}

export function verbHelpText(
	verbName: string,
	options: VerbHelpOptions = {},
): string {
	const verb = CANONICAL_VERBS.find((candidate) => candidate.name === verbName);
	if (!verb) {
		throw new Error(`verbHelpText called with unknown verb: ${verbName}`);
	}

	const statusLine =
		options.implemented === undefined
			? ""
			: options.implemented
				? "Status: implemented in this composition\n"
				: "Status: not yet implemented in this composition\n";

	if (verb.name === "cd") {
		return `HoBo CD

Usage:
  hobo cd up [--what-if] [--mode incremental|complete] [--project <dir>] [-y]
  hobo cd down [--what-if] [--project <dir>]
  hobo cd plan|status [--mode incremental|complete] [--project <dir>]
  hobo cd <deploy subcommand>     Any hobo deploy subcommand (freight, pipeline, promote, ...)

Role: ${verb.role}
${statusLine}
The CD project is a HoBo project. Its lifecycle is the same engine as hobo
up/down/plan, so re-running up is idempotent, a changed declaration is an
upsert, down then up re-creates, and --mode complete prunes what is no longer
declared. --what-if (aliases --dry-run, --preview) prints the change set and
changes nothing.

Project: --project <dir>, then HOBO_CD_PROJECT, then the bundled CD project,
then the working directory.

up builds HoBo.CD's current commit once with its store binding bundled from the
owner's store session (removed once staged), then promotes that build to
production. Without the owner's
store session it stops with HOBO_CD_UP_STORE_SESSION_REQUIRED.
`;
	}

	if (verb.name === "ci") {
		return `HoBo CI

Usage:
  hobo ci connect
  hobo ci enable
  hobo ci route
  hobo ci list|ls
  hobo ci inspect
  hobo ci logs
  hobo ci grep
  hobo ci rerun
  hobo ci status
  hobo ci deploy

Role: ${verb.role}
${statusLine}`;
	}

	if (verb.name === "deploy") {
		return `HoBo deploy

Usage:
  hobo deploy <subcommand> [--format json|text] [--simulate] [--yard <file,...>]

Each subcommand takes exactly the flags its usage line names, plus --format,
--simulate and --yard (Yard/Camp topology: a yard.ts module, or a delivery
module exporting yards/camps; also HOBO_CD_TOPOLOGY). Any other flag is
refused with Unknown option. No Bindle is needed in the working directory.

Freight:
  hobo deploy freight record --file <freight-manifest.json>
  hobo deploy freight list [--bindle <name>] [--limit <n>]
  hobo deploy freight show|yank|approve <freight-id|alias> [--camp <camp>] [--reason <text>]
Sources and pipelines (also as code: hobo.delivery.ts):
  hobo deploy source define --file <f> | list | poll <name>
  hobo deploy pipeline apply --file <pipeline.json|hobo.delivery.ts> | show <name> | list
  hobo deploy window define --file <f> | list | override <window> --camp <a,b> --reason <text>
  hobo deploy publisher define --file <publisher.json>
Promotion:
  hobo deploy promote <freight> --camp <a,b> [--pipeline <p> --node <n>] [--strategy <s>] [--propose]
  hobo deploy status|logs [--camp <camp>]
  hobo deploy rollback --camp <camp> --reason <text> [--to <set-id>]
  hobo deploy reconcile --camp <camp>
  hobo deploy preview create <freight> --source-camp <camp> | preview list
  hobo deploy verify show <verification-id>
  hobo deploy metrics [--window-ms <ms>]
Agents (double opt-in; a reconciler is a fleet device with role RECONCILER):
  hobo deploy agent token|enroll|approve-key|accept|run|revoke
  aliases of hobo fleet token create|enroll --token-file|member approve|
  member accept|run|member revoke; --token <value> is refused
Fleet and policy:
  hobo deploy campset define|list
  hobo deploy camp list|show|enroll|taint|untaint|manage
  hobo deploy placement define|decide|show
  hobo deploy scores report --file <snapshot.json>
  hobo deploy fanout show|halt|resume|rollback
  hobo deploy failover list|approve
  hobo deploy rebalance --pipeline <p> --node <n> --reason <text>
  hobo deploy compliance show <camp>
  Rails promote through \`promote\` with Rail Freight.
Hosting supervision (unchanged):
  hobo deploy hosting-status|hosting-resume|hosting-cancel|hosting-resume-mutation <deployment-id>

Role: ${verb.role}
${statusLine}
Every refusal carries a code and a next step. Agents (HOBO_AGENT_ID) propose
by default. --simulate is the only fixture path and every simulated result is
labelled. See apps/cli/CD.md.
`;
	}

	if (verb.name === "identity") {
		return `HoBo identity

Usage:
  hobo identity status
  hobo identity inspect <migration-id>
  hobo identity agent discover <https-resource>
  hobo identity agent register <agent.json>
  hobo identity agent status|claim|poll|token|rotate|revoke <https-resource> <registration-ref>

Role: ${verb.role}
${statusLine}
Agent registration config (agent.json):
  {"resource":"https://broker.example/","binding":{"sessionId":"session-1","tenantId":"tenant-1","projectId":"my-app","audience":"broker-api","service":"https://broker.example/"},"requestedScopes":["deploy:write"]}

Metadata controls registration and scopes. The selected broker advertises
resourceMetadataUrl; placement uses a server-issued token obtained through
private_key_jwt. Keys and claim-poll credentials remain in owner-only HOBO_HOME
files. token verifies exchange and prints references and expiry only.

Agent claim returns a human approval URL; poll completes that principal claim.
Human login and infrastructure ownership remain independent. After hobo claim
binds infrastructure, required rotation gates further agent management.
rotate uses the advertised endpoint and verifies replacement key proof.
revoke refuses further agent token exchange and placement.
`;
	}

	if (verb.name === "new") {
		return `HoBo new

Usage:
  hobo new <name> [global flags] [-t <starter-id>] [--force]

Role: ${verb.role}
${statusLine}
Scaffold an offline SDK program with checked-in generated bindings.
Starters: starter.cli.api (default), starter.cli.todo, starter.cli.agent, starter.cli.fullstack.
A unique short name from the catalog can also select a starter.

Example:
  hobo new my-app -t starter.cli.api
`;
	}

	if (verb.name === "stub") {
		return `HoBo stub

Usage:
  hobo stub [global flags] [--check]

Role: ${verb.role}
${statusLine}
Materialize the contract-backed trainable stubs codegen emits for the
project's bindle steps (src/_generated/trainables.ts) — one training.define()
per step, served from its contract example until a training artifact is
promoted. Pass --check to validate the generated tree without writing.

Example:
  hobo stub --check
`;
	}

	if (verb.name === "codegen") {
		return `HoBo codegen

Usage:
  hobo codegen [global flags] [--check]

Role: ${verb.role}
${statusLine}
Regenerate the project's checked-in src/_generated/ tree from its
WIT/Zod/allow/bindle sources. Pass --check to report drift without writing
(exits non-zero when the tree is stale) — the same generator hobo build
asserts freshness against.

Example:
  hobo codegen --check
`;
	}

	if (verb.name === "build") {
		return `HoBo build

Usage:
  hobo build [global flags]

Role: ${verb.role}
${statusLine}
Compile the project's services to wasm components, asserting the checked-in
generated tree is fresh first (same generator as hobo codegen --check).

Example:
  hobo build
`;
	}

	if (verb.name === "collect") {
		return `HoBo collect

Usage:
  hobo collect [global flags] [--check]

Role: ${verb.role}
${statusLine}
Run resource collection over the project Bindle and print the manifest IR.
Pass --check to enforce the golden manifest instead of printing.

Example:
  hobo collect --json
`;
	}

	if (verb.name === "doctor") {
		return `HoBo doctor

Usage:
  hobo doctor [global flags] [--home <path>] [--offline]
  hobo doctor [global flags] [--home <path>] [--assist] [--fix]

Role: ${verb.role}
${statusLine}
Check local hosting readiness, the selected deployment target and the
toolchain. Use the same --home path as hobo up to inspect that installation.

Signed-in options:
  --assist  Ask an authorized agent for advice. The agent cannot apply changes.
  --fix     Repair local owner-only permissions and recheck them.

Use either option or both together. Neither is available with --offline.

Examples:
  hobo doctor --json
  hobo doctor --assist --fix
`;
	}

	if (verb.name === "dev") {
		return `HoBo dev

Usage:
  hobo dev [global flags] [--once] [--serve] [--port <port>] [--host <host>] [--home <path>]
           [--devenv | --no-devenv] [--devenv-profile <name>]

Role: ${verb.role}
${statusLine}
Serve the project on the local Yard (bare-metal runtime-local). Long-lived
on an interactive terminal; --once (or a non-TTY / --json run) probes and
exits for tests and CI. Pass --serve to force the long-lived server from a
non-TTY caller (agent, supervisor, container); --once and --json win over --serve.
Pass --devenv to enter the project's devenv shell first. Use --devenv-profile
to select a profile declared by the project. The local Yard still owns placement.

Example:
  hobo dev --once
  hobo dev --serve --port 4000
`;
	}

	if (verb.name === "login") {
		return `HoBo login

Usage:
  hobo login [global flags] [--home <path>] [--broker <uri>]
  hobo login --relay <https-origin>
  hobo login --logout [--home <path>]

Role: ${verb.role}
${statusLine}
Obtain a dev session/identity context and persist it to .hobo/session.json
so hobo up / hobo down run under it. --broker targets a remote Conductor
endpoint (--broker-uri is an accepted alias).

--logout clears the local login session. Revoke upstream access at the issuer.

--relay signs in to an already configured HoBo CI relay instead: the owner
confirms one code with the configured identity provider. The session lives in this process's
memory; nothing is written. hobo ci and hobo cd take --relay <https-origin>
to sign in the same way when a credential is first needed.

Example:
  hobo login
  hobo login --relay https://relay.example
`;
	}

	if (verb.name === "plan") {
		return `HoBo plan

Usage:
  hobo plan [global flags]

Role: ${verb.role}
${statusLine}
Dry-run the up decision (read-only): parse the project Bindle, run the
Planner against the provider registry, and render the content-addressed
DeploymentPlan. An unsatisfiable manifest exits non-zero with remediation.

Example:
  hobo plan --json
`;
	}

	if (verb.name === "up") {
		return `HoBo up

Usage:
  hobo up [global flags] [--to <revision> | --rollback] [--anonymous]
          [--broker <uri>] [--home <path>] [--hold]

Role: ${verb.role}
${statusLine}
Deploy the project Bindle through the Conductor with progress on stderr.
HoBo sets up local hosting automatically when needed.
Run hobo doctor to check readiness.

For a prebuilt static site, use a folder containing only public files,
with index.html at its root. Review the folder before serving it locally.
  hobo up --cwd ./dist --what-if
  hobo up --cwd ./dist
  hobo down --cwd ./dist

Choose --to to pin a revision or --rollback to restore the previous one.
Use --anonymous (alias --temporary) to deploy without an account.
Use --broker (alias --broker-uri) to target a remote Conductor.
Use --hold to stage without applying.

Example:
  hobo up --anonymous
`;
	}

	if (verb.name === "down") {
		return `HoBo down

Usage:
  hobo down [global flags] [--force]

Role: ${verb.role}
${statusLine}
Tear down what up realized: reverse-dependency destroy of every provisioned
resource, with progress on stderr.

Example:
  hobo down
`;
	}

	const body =
		options.implemented === true
			? `This shell dispatches ${verb.name} to the handler wired by the composition root.`
			: `${verb.name} is not yet implemented: this shell dispatches through the shared command registry, and un-wired compositions serve the intentional stub envelope (exit non-zero) until the owning slice injects a handler.`;

	return `HoBo ${verb.name}

Usage:
  hobo ${verb.name} [global flags] [args]

Role: ${verb.role}
${statusLine}
${body}
`;
}
