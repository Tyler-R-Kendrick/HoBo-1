/**
 * Coverage lane. Deliberately separate from `vitest.config.ts`, which keeps
 * `coverage: { enabled: false }` so the ordinary test lanes stay fast.
 *
 * Scoped to first-party package sources. The root config's default discovery
 * also sweeps in `external/` (vendored projects that are not ours),
 * `.optimizexp/` feature suites — measuring those as if they were HoBo package
 * coverage would report a number that means nothing.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

function workspaceSrcAliases(): { find: RegExp; replacement: string }[] {
	const aliases: { find: RegExp; replacement: string }[] = [];
	const roots = ["packages", "apps", "tools"].map((dir) =>
		path.join(root, dir),
	);
	while (roots.length > 0) {
		const dir = roots.pop();
		if (dir === undefined) {
			continue;
		}
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		if (entries.includes("package.json")) {
			const manifest = path.join(dir, "package.json");
			let name: string | undefined;
			try {
				name = JSON.parse(readFileSync(manifest, "utf8")).name;
			} catch {
				name = undefined;
			}
			const entry = ["src/index.ts", "src/index.tsx"]
				.map((candidate) => path.join(dir, candidate))
				.find((candidate) => existsSync(candidate));
			if (name?.startsWith("@hobo/") && entry !== undefined)
				aliases.push({
					find: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
					replacement: entry,
				});
			continue;
		}
		for (const entry of entries)
			if (!entry.startsWith(".") && entry !== "node_modules")
				roots.push(path.join(dir, entry));
	}
	return aliases;
}

export default defineConfig({
	resolve: { alias: workspaceSrcAliases() },
	test: {
		environment: "node",
		/**
		 * Isolated, unlike the fast lanes. `isolate: false` was a speed
		 * optimization, and in this lane it bought nondeterminism: two
		 * consecutive full runs of the same commit produced 253 and then 66
		 * failures, with cross-file pathologies like one test fetching another
		 * test file's server out of the shared module registry. A measurement
		 * lane whose failure set is a coin flip corrupts both signals it exists
		 * to produce — the failures are noise, and every flaked file's source
		 * drags the coverage number it was supposed to certify. Package-scoped
		 * runs pass with and without isolation, so the sharing only ever paid
		 * at full scale, which is exactly where it broke. The ordinary lanes
		 * keep their speed; this one buys back determinism.
		 */
		isolate: true,
		fileParallelism: true,
		pool: "threads",
		globalSetup: [
			// The run's root of throwaway HOBO_HOMEs (test/setup/hobo-test-homes.ts).
			fileURLToPath(
				new URL("./test/setup/hobo-test-homes.ts", import.meta.url),
			),
			fileURLToPath(
				new URL(
					"./packages/internal/runtime/wasm/test/wasmtime-global-setup.ts",
					import.meta.url,
				),
			),
		],
		// Every test file gets a throwaway HOBO_HOME, so a test that omits an
		// explicit one cannot write into the developer's real ~/.hobo -- and, for
		// this lane especially, cannot *read* state an earlier file left there.
		// See test/setup/isolate-hobo-home.ts for the incident that prompted it: a
		// clean run left 33 files under ~/.hobo/durable, including an auth session
		// written by a test whose whole assertion was that `auth --help` prints a
		// help page.
		//
		// Even isolated, files race through one real ~/.hobo unless each gets
		// its own -- and, until this line came back, this was the only lane
		// without the guard.
		setupFiles: [
			fileURLToPath(
				new URL("./test/setup/isolate-hobo-home.ts", import.meta.url),
			),
		],
		testTimeout: 30_000,
		hookTimeout: 30_000,
		reporters: ["dot"],
		include: [
			"packages/**/test/**/*.test.ts",
			"apps/*/test/**/*.test.ts",
			"tools/*/test/**/*.test.ts",
		],
		exclude: [
			"**/node_modules/**",
			"**/dist/**",
			"**/.optimizexp/**",
			// Live lanes: these fail by design when their binary or toolchain is
			// absent, which is a deliberate "no silent skip" policy, not coverage.
			"**/test/live-*.test.ts",
			"**/*.integration.test.ts",
			// Asserts that a bindle importing an *uninstalled* workspace package
			// surfaces BindleImportError rather than a confusing "no bindle". Its
			// premise is a module that cannot resolve, and this lane's alias map
			// (above) deliberately makes every workspace package resolvable from
			// anywhere — so the import succeeds and the expected throw never
			// happens. Excluded here only; it runs in every other lane, which is
			// where that behaviour actually needs proving.
			"packages/internal/core/commands/test/loader.test.ts",
		],
		coverage: {
			enabled: true,
			provider: "v8",
			all: true,
			include: [
				"packages/internal/*/*/src/**/*.ts",
				"packages/{sdk,core,platform-sdk,engine}/**/index.ts",
				"packages/internal/providers/*/*/src/**/*.ts",
				"apps/*/src/**/*.ts",
				"tools/*/src/**/*.ts",
			],
			exclude: [
				"**/*.test.ts",
				"**/dist/**",
				"**/node_modules/**",
				"**/*.d.ts",
				"**/_generated/**",
			],
			reporter: ["text-summary", "json-summary"],
			/**
			 * Write the report even when tests fail.
			 *
			 * The default is `false`, which means a single failing test anywhere in
			 * the workspace suppresses the coverage report entirely -- not the
			 * thresholds, the *report*. That is backwards for a ratchet: the moment
			 * you most need to know where coverage stands is when something is
			 * broken, and a lane that answers "no number" is indistinguishable from
			 * one that was never run.
			 *
			 * It cost this campaign five full runs, each ~25 minutes, that produced
			 * no summary at all. The thresholds below still fail the build; this
			 * only stops the measurement being thrown away with it.
			 */
			reportOnFailure: true,
			reportsDirectory: "./.coverage",
			/**
			 * A ratchet, not a target.
			 *
			 * Measured 2026-08-20 with the workspace src alias map above in place:
			 * statements 80.00%, branches 67.83%, functions 84.80%, lines 81.40%.
			 *
			 * Where those points came from, in order:
			 *   77.74 / 65.84 / 82.27 / 79.12  starting point
			 *   79.57 / 67.29 / 84.50 / 80.96  after the alias map — same tests,
			 *                                  corrected attribution, no new assertions
			 *   80.00 / 67.83 / 84.80 / 81.40  after new suites for genuinely
			 *                                  untested modules (layout-model,
			 *                                  netbird-api, ci-guard parse/
			 *                                  fixture-runner/workflows)
			 *
			 * Re-measured 2026-08-25 under the isolated lane (isolate: true, see
			 * above): statements 89.40%, branches 81.90%, functions 91.60%, lines
			 * 90.41%. Every repo-wide metric now clears the 80% goal, branches
			 * included; the floors below are re-baselined to that run.
			 *
			 * Set at the measured line rather than at the goal deliberately, for the
			 * reason the Stryker configs already give: a gate nobody can pass gets
			 * deleted, not met. Raise each number as the real one improves; never
			 * lower one to make a red build green.
			 *
			 * The remaining sub-80 package is runtime-wasm (shells out to
			 * jco/wasmtime) — it needs a harness, not more of the same tests.
			 */
			thresholds: {
				statements: 87,
				branches: 79,
				functions: 89,
				lines: 88,

				/**
				 * Per-package floors, so the repo-wide aggregate cannot hide a
				 * package sitting at 40%.
				 *
				 * Without these, adding well-covered code to a healthy package
				 * offsets a regression in a weak one and the single global number
				 * never moves. Each floor is that package's own measured coverage
				 * under the isolated lane on 2026-08-25, minus two points -- enough
				 * slack to absorb harmless churn, tight enough to catch a real drop.
				 *
				 * The 2026-08-25 re-baseline moved twelve metrics *down* (adapters,
				 * ci-guard, dispatcher, kv-redis-compatible and packs functions;
				 * manifest-plan statements/branches/lines; mcp branches; yards
				 * statements/functions/lines). Those floors were set from the
				 * shared-state lane, where files inherited coverage from modules
				 * other test files had loaded into the same worker; isolate: true
				 * attributes coverage to what each file actually exercises. This is
				 * a recalibration of the instrument, not a shed -- the same tests
				 * assert the same behaviour.
				 *
				 * These are a ratchet, not a target. The goal remains 80% on every
				 * metric everywhere; the floors below record where each package
				 * actually stands so the climb is monotonic. Raise one when its real
				 * number improves. Never lower one to make a red build green -- if a
				 * package genuinely needs to shed coverage, that is a conversation,
				 * not a config edit.
				 *
				 * Packages under 50 statements are not gated: the percentages swing
				 * too far on a single line to mean anything.
				 */
				"packages/{secrets/{1password,bitwarden,infisical,openbao,opensesame},identity/better-auth,data/drizzle,bindles/hono}/**":
					{ statements: 87, branches: 85, functions: 84, lines: 89 },
				"packages/internal/identity/auth-md/**": {
					statements: 85,
					branches: 79,
					functions: 81,
					lines: 86,
				},
				"packages/internal/manifest/bindings/**": {
					statements: 94,
					branches: 89,
					functions: 95,
					lines: 94,
				},
				"packages/internal/core/bindles/**": {
					statements: 85,
					branches: 79,
					functions: 88,
					lines: 85,
				},
				"packages/internal/economics/broker/**": {
					statements: 85,
					branches: 79,
					functions: 89,
					lines: 86,
				},
				"packages/internal/core/camps/**": {
					statements: 97,
					branches: 96,
					functions: 98,
					lines: 98,
				},
				"packages/internal/manifest/matrix/**": {
					statements: 95,
					branches: 81,
					functions: 95,
					lines: 97,
				},
				"packages/internal/manifest/profiles/**": {
					statements: 92,
					branches: 84,
					functions: 98,
					lines: 93,
				},
				"tools/ci-guard/**": {
					statements: 91,
					branches: 88,
					functions: 90,
					lines: 91,
				},
				"packages/internal/core/claims/**": {
					statements: 87,
					branches: 81,
					functions: 96,
					lines: 90,
				},
				"packages/internal/core/commands/**": {
					statements: 89,
					branches: 79,
					functions: 93,
					lines: 89,
				},
				"packages/internal/core/control-plane/**": {
					statements: 90,
					branches: 79,
					functions: 92,
					lines: 91,
				},
				"packages/internal/runtime/componentize/**": {
					statements: 91,
					branches: 83,
					functions: 93,
					lines: 91,
				},
				"packages/internal/testing/conformance/**": {
					statements: 89,
					branches: 78,
					functions: 92,
					lines: 89,
				},
				"packages/internal/providers/runtime/connectivity/**": {
					statements: 85,
					branches: 78,
					functions: 87,
					lines: 87,
				},
				"packages/{connectors,swe}/**": {
					statements: 88,
					branches: 80,
					functions: 88,
					lines: 88,
				},
				"packages/internal/testing/contract-harness/**": {
					statements: 86,
					branches: 85,
					functions: 98,
					lines: 85,
				},
				"packages/internal/core/contracts/**": {
					statements: 87,
					branches: 79,
					functions: 86,
					lines: 87,
				},
				"packages/internal/ui/control-api/**": {
					statements: 94,
					branches: 89,
					functions: 98,
					lines: 94,
				},
				"packages/internal/providers/bindles/convex/**": {
					statements: 98,
					branches: 94,
					functions: 98,
					lines: 98,
				},
				"packages/internal/core/kernel/**": {
					statements: 91,
					branches: 83,
					functions: 95,
					lines: 91,
				},
				"packages/internal/data/cqrs/**": {
					statements: 89,
					branches: 84,
					functions: 83,
					lines: 91,
				},
				"packages/internal/data/postgres/**": {
					statements: 94,
					branches: 92,
					functions: 95,
					lines: 94,
				},
				"packages/internal/economics/dispatcher/**": {
					statements: 92,
					branches: 85,
					functions: 89,
					lines: 92,
				},
				"packages/internal/training/evals/**": {
					statements: 90,
					branches: 89,
					functions: 94,
					lines: 91,
				},
				"packages/internal/data/events/**": {
					statements: 90,
					branches: 80,
					functions: 87,
					lines: 92,
				},
				"tools/fuzz/**": {
					statements: 89,
					branches: 78,
					functions: 92,
					lines: 91,
				},
				"apps/cli/**": {
					statements: 87,
					branches: 78,
					functions: 88,
					lines: 88,
				},
				"packages/internal/providers/iac/{alchemy,crossplane,pulumi,terraform}/**":
					{
						statements: 84,
						branches: 80,
						functions: 88,
						lines: 84,
					},
				"packages/internal/identity/core/**": {
					statements: 88,
					branches: 79,
					functions: 90,
					lines: 89,
				},
				"packages/internal/core/junctions/**": {
					statements: 95,
					branches: 90,
					functions: 98,
					lines: 95,
				},
				"packages/internal/data/kv/**": {
					statements: 86,
					branches: 78,
					functions: 80,
					lines: 92,
				},
				"packages/internal/core/management/**": {
					statements: 97,
					branches: 87,
					functions: 94,
					lines: 96,
				},
				"packages/internal/manifest/capability/**": {
					statements: 93,
					branches: 89,
					functions: 96,
					lines: 93,
				},
				"packages/internal/manifest/declaration/**": {
					statements: 96,
					branches: 94,
					functions: 98,
					lines: 96,
				},
				"packages/internal/manifest/plan/**": {
					statements: 88,
					branches: 84,
					functions: 98,
					lines: 92,
				},
				"packages/internal/manifest/request/**": {
					statements: 96,
					branches: 92,
					functions: 98,
					lines: 96,
				},
				"tools/manifest-round-trip/**": {
					statements: 94,
					branches: 91,
					functions: 98,
					lines: 98,
				},
				"apps/mcp/**": {
					statements: 95,
					branches: 82,
					functions: 96,
					lines: 97,
				},
				"packages/internal/providers/packs/**": {
					statements: 83,
					branches: 80,
					functions: 85,
					lines: 83,
				},
				"packages/internal/core/patterns/**": {
					statements: 88,
					branches: 80,
					functions: 93,
					lines: 89,
				},
				"packages/internal/core/policy/**": {
					statements: 92,
					branches: 92,
					functions: 91,
					lines: 92,
				},
				"packages/internal/providers/cloud/aws/**": {
					statements: 91,
					branches: 79,
					functions: 96,
					lines: 91,
				},
				"packages/internal/providers/training/ax/**": {
					statements: 95,
					branches: 79,
					functions: 98,
					lines: 98,
				},
				"packages/internal/providers/cloud/azure/**": {
					statements: 91,
					branches: 78,
					functions: 97,
					lines: 92,
				},
				"packages/internal/providers/cloud/browser-wasm/**": {
					statements: 83,
					branches: 79,
					functions: 91,
					lines: 84,
				},
				"packages/internal/providers/cloud/cloudflare/**": {
					statements: 89,
					branches: 79,
					functions: 92,
					lines: 90,
				},
				"packages/internal/providers/data/convex/**": {
					statements: 87,
					branches: 78,
					functions: 93,
					lines: 87,
				},
				"packages/internal/providers/cloud/digitalocean/**": {
					statements: 90,
					branches: 78,
					functions: 96,
					lines: 91,
				},
				"packages/internal/providers/cloud/flux/**": {
					statements: 96,
					branches: 96,
					functions: 98,
					lines: 96,
				},
				"packages/internal/providers/cloud/gcp/**": {
					statements: 89,
					branches: 78,
					functions: 94,
					lines: 90,
				},
				"packages/internal/providers/cloud/hetzner/**": {
					statements: 93,
					branches: 80,
					functions: 95,
					lines: 93,
				},
				"packages/internal/providers/cloud/hostinger/**": {
					statements: 88,
					branches: 78,
					functions: 95,
					lines: 89,
				},
				"packages/internal/providers/cloud/kafka/**": {
					statements: 87,
					branches: 81,
					functions: 91,
					lines: 88,
				},
				"packages/internal/providers/cloud/kubernetes/**": {
					statements: 87,
					branches: 79,
					functions: 94,
					lines: 88,
				},
				"packages/internal/providers/cloud/lakebed/**": {
					statements: 85,
					branches: 84,
					functions: 80,
					lines: 85,
				},
				"packages/internal/providers/data/neon/**": {
					statements: 87,
					branches: 78,
					functions: 93,
					lines: 88,
				},
				"packages/internal/providers/cloud/netlify/**": {
					statements: 83,
					branches: 78,
					functions: 81,
					lines: 83,
				},
				"packages/internal/providers/data/prisma-postgres/**": {
					statements: 90,
					branches: 81,
					functions: 96,
					lines: 90,
				},
				"packages/internal/providers/cloud/railway/**": {
					statements: 97,
					branches: 96,
					functions: 98,
					lines: 96,
				},
				"packages/internal/providers/cloud/ttl-sh/**": {
					statements: 91,
					branches: 87,
					functions: 91,
					lines: 91,
				},
				"packages/internal/providers/data/upstash/**": {
					statements: 87,
					branches: 78,
					functions: 90,
					lines: 88,
				},
				"packages/internal/providers/cloud/vercel/**": {
					statements: 87,
					branches: 79,
					functions: 89,
					lines: 88,
				},
				"packages/internal/providers/cloud/webernetes/**": {
					statements: 92,
					branches: 89,
					functions: 90,
					lines: 94,
				},
				"packages/internal/providers/runners/blacksmith/**": {
					statements: 88,
					branches: 79,
					functions: 98,
					lines: 88,
				},
				"packages/internal/providers/runners/depot/**": {
					statements: 93,
					branches: 87,
					functions: 94,
					lines: 93,
				},
				"packages/internal/providers/runners/github/**": {
					statements: 87,
					branches: 82,
					functions: 87,
					lines: 87,
				},
				"packages/internal/manifest/recipes/**": {
					statements: 89,
					branches: 82,
					functions: 95,
					lines: 90,
				},
				"packages/internal/core/registry/**": {
					statements: 93,
					branches: 87,
					functions: 98,
					lines: 94,
				},
				"packages/internal/observability/replay/**": {
					statements: 86,
					branches: 80,
					functions: 82,
					lines: 88,
				},
				"packages/internal/runtime/core/**": {
					statements: 86,
					branches: 78,
					functions: 85,
					lines: 86,
				},
				"packages/internal/runtime/{browser,celld,cloud-native,dapr,local,oci,rivet,wasm}/**":
					{ statements: 86, branches: 83, functions: 87, lines: 87 },
				"tools/schema-tools/**": {
					statements: 88,
					branches: 83,
					functions: 92,
					lines: 90,
				},
				"packages/internal/core/sdk/**": {
					statements: 96,
					branches: 89,
					functions: 98,
					lines: 96,
				},
				"tools/stage-gate/**": {
					statements: 86,
					branches: 89,
					functions: 89,
					lines: 86,
				},
				"packages/internal/core/stations/**": {
					statements: 91,
					branches: 85,
					functions: 94,
					lines: 91,
				},
				"packages/internal/observability/status-page/**": {
					statements: 92,
					branches: 82,
					functions: 91,
					lines: 93,
				},
				"packages/internal/data/eventstore-sqlite/**": {
					statements: 90,
					branches: 82,
					functions: 94,
					lines: 91,
				},
				"packages/internal/testing/core/**": {
					statements: 89,
					branches: 81,
					functions: 94,
					lines: 91,
				},
				"packages/internal/core/trails/**": {
					statements: 86,
					branches: 78,
					functions: 91,
					lines: 87,
				},
				"packages/internal/training/core/**": {
					statements: 93,
					branches: 83,
					functions: 98,
					lines: 96,
				},
				"packages/internal/training/pipeline/**": {
					statements: 92,
					branches: 85,
					functions: 94,
					lines: 93,
				},
				"packages/internal/manifest/trust/**": {
					statements: 89,
					branches: 87,
					functions: 87,
					lines: 89,
				},
				"packages/internal/providers/bindles/wasp/**": {
					statements: 88,
					branches: 81,
					functions: 93,
					lines: 90,
				},
				"packages/internal/runtime/wit/**": {
					statements: 89,
					branches: 82,
					functions: 92,
					lines: 89,
				},
				"packages/internal/core/yards/**": {
					statements: 83,
					branches: 84,
					functions: 78,
					lines: 83,
				},
			},
		},
	},
});
