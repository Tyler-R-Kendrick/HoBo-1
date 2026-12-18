# hello-bindle

One public page, one private API, one greeting. Run the commands below
from the repository root after [installing the workspace](../../README.md#quickstart).
You can skip the Docker routing demo for this example.

## Run

```sh
pnpm hobo dev --serve --cwd examples/hello-bindle
```

Use the URL after `listening on`. The page heading is **howdy**.
Try these paths on the same server.

| Path | Greeting |
| --- | --- |
| `/` | howdy, world |
| `/?name=Bo` | howdy, Bo |
| `/?name=Bo%20and%20friends` | howdy, Bo and friends |

Press <kbd>Ctrl</kbd> + <kbd>C</kbd> when you’re done.
If you see `EADDRINUSE`, rerun with `--port 4100`. If the CLI reports
a missing submodule, [restore the pinned checkout](../../README.md#how-to-work-in-this-repo).

## Change the greeting

In [`src/bindle.ts`](src/bindle.ts), find the shared settings.

```ts
const campEnv = env({ GREETING_PREFIX: "howdy", APP_TITLE: "howdy" });
```

Change just `GREETING_PREFIX` to `"ahoy"`, restart the command and visit
`/?name=Bo` again. The heading stays **howdy** and the greeting changes to
**ahoy, Bo**. Restore `"howdy"` before running the tests, which check the
original settings.

## Follow the request

1. The [Bindle](src/bindle.ts) attaches the settings to both Hono handlers
   with `.with(campEnv)`. The web service declares `.dependsOn(a)`, where
   `a` is the private API.
2. The [web handler](src/webapp.ts) reads `APP_TITLE` and uses the address
   the Camp provides in `services__api__http__0` to call `/hello?name=Bo`.
3. The [API](src/api.ts) reads `GREETING_PREFIX` and returns JSON. The page
   renders the message. Only the web service needs a public port.

## Check it from a terminal

Stop the foreground server first. The first command probes the page once
and exits. Look for `-> 200`. The [tests](test/) also check the Bindle,
the collected manifest and both handlers.

```sh
pnpm hobo dev --once --cwd examples/hello-bindle
pnpm --filter @hobo/example-hello-bindle test
```

[More examples](../README.md) · [Get help](../../SUPPORT.md)
