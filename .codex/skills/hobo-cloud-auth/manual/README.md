# Verify HoBo sign-in from Codex Cloud

These checks exercise the [Codex-only skill](../SKILL.md). Its decisions depend on Codex MCP OAuth and the Cloud computer’s HTTP Previews. Other harnesses use different owner channels. There is no shared skill registration, test discovery pattern, workspace package or pipeline job for these checks.

## Run manually

Use a trusted checkout on Linux with a non-loopback IPv4 interface, Node 24.4 or later, the repository dependencies installed and `codex` on PATH. Tested with Codex CLI 0.172.0-alpha.2. The SDK driver requires a client that supports namespaced MCP tool calls. Run from the repository root.

```sh
manual=.codex/skills/hobo-cloud-auth/manual
npm install --prefix "$manual" --no-save --no-package-lock --ignore-scripts \
  @openai/codex-sdk@0.178.0 selfsigned@5.5.0
node "$manual/policy.mts"
node --import ./scripts/lib/ts-loader.mts "$manual/oauth.mts"
node "$manual/sdk.mts"
```

Installation downloads the pinned tools into the ignored manual directory. The checks run locally with disposable profiles. They need no model key, owner account, public tunnel or change to the current environment. Stop if you see a real consent request. Remove only this directory’s generated `node_modules` when finished.

To check the same stdin entry point Codex uses, run this from the repository root. It should print `{"action":"auth_check"}`. It does not initiate a sign-in. Malformed input returns only `{"action":"invalid"}` and exits with status 1.

```sh
printf '%s\n' '{"flow":"relay-mcp","cloudWeb":true}' | node .codex/skills/hobo-cloud-auth/scripts/route.mts
```

## What the results establish

The setup-only case checks that the SDK observes exactly `auth_check` followed by the simulated read-only `relay_preflight`. It makes no preview lookup, owner request or deployment. The trace tests routing. Qualifying the live relay still requires a protected read.

- **Policy** checks all combinations of client location, flow and auth result. It also covers stale discovery, wrong-machine results, an applied change, invalid origins, reserved ports and a real occupied socket.
- **OAuth** starts Codex’s actual MCP login client against the repository’s HoBo relay OAuth implementation. A synthetic GitHub approval replaces provider access. Default loopback rejects a non-loopback connection. The other run advertises HTTPS. A local TLS edge using an in-memory certificate rejects an anonymous request and forwards the simulated owner’s complete path and query to the non-loopback listener. Both runs require dynamic registration, matching state, a successful S256 PKCE exchange and a successful client exit. Only an inert fixture response reaches the disposable Codex profile.
- **SDK** loads the skill in a fresh project, calls `Codex.startThread().runStreamed()` and compares completed MCP events with the local server’s call log. A scripted Responses endpoint follows the actual decision helper’s next action. The expected trace is used only for assertions. No hosted model interprets the prose. Fixture tools stand in for the protected read, Cloud environment lookup, owner guidance and retry. Each scenario must finish exactly one SDK turn and emit the expected final decision. A verified session must emit only `auth_check`. Missing port guidance requires a failed return and a successful lookup. A configured port must lead to verification without setup guidance. After an edit, auth is checked again before discovery. A pending change cannot trigger a duplicate prompt.

These are deterministic harness tests. They do not prove a live ChatGPT owner session, a provider’s consent screen, the hosted gateway or a model’s judgment. For a requested real sign-in, use the skill in the intended web chat and verify the final protected read there. Do not use live sign-in to run these checks.
