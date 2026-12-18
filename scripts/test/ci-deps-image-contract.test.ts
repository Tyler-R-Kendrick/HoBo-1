import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { relayRunsOn } from "../checks/lint-actions.ts";
import {
	BUCKET_PERMISSIONS,
	elevated,
	matchesAny,
	parseLane,
	relayRequest,
} from "../ci/ci-lanes.mts";
import { depsContextPaths } from "../lib/deps-key.mts";

const WORKER_STORAGE_FS =
	"packages/internal/providers/ci/gh-actions/src/isolated-worker/worker-storage-fs.ts";
const STORAGE_ADMISSION =
	"packages/internal/providers/ci/gh-actions/src/isolated-worker/storage-admission.ts";
const HOST_CAPACITY =
	"packages/internal/providers/ci/gh-actions/src/isolated-worker/host-capacity.ts";
const MOUNT_TEST = "scripts/test/ci-deps-image-mount.test.ts";

function importSpecifiers(source: string): readonly string[] {
	return [
		...source.matchAll(
			/^import\s+(?:type\s+)?[\s\w{},*]*\s+from\s+["']([^"']+)["']/gm,
		),
	].map((match) => {
		const specifier = match[1];
		assert.ok(specifier, `import without specifier: ${match[0]}`);
		return specifier;
	});
}

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const dockerfile = read(
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/Dockerfile",
);
const build = read(
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/build-deps.sh",
);
const toolchainBuild = read(
	"packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh",
);

function includes(text: string, expected: string): void {
	assert.ok(text.includes(expected), `missing: ${expected}`);
}

describe("CI deps image build contract", () => {
	it("reuses the host store and stages only node_modules outside the work dir", () => {
		includes(dockerfile, "FROM ${TOOLCHAIN_IMAGE} AS fetch");
		const cacheMount =
			"--mount=type=cache,id=hobo-pnpm-store,target=/pnpm-store,uid=1000,gid=1000";
		assert.equal(dockerfile.split(cacheMount).length, 3);
		includes(dockerfile, "pnpm fetch --frozen-lockfile");
		includes(dockerfile, "FROM fetch AS install");
		includes(dockerfile, `RUN --network=none ${cacheMount}`);
		includes(
			dockerfile,
			"pnpm install --frozen-lockfile --offline --ignore-scripts",
		);
		includes(
			dockerfile,
			"pnpm rebuild @ast-grep/cli @bufbuild/buf esbuild protobufjs",
		);
		includes(dockerfile, "FROM ${TOOLCHAIN_IMAGE} AS final");
		includes(dockerfile, 'target="/opt/hobo-deps/${source#./}"');
		includes(dockerfile, "-type d -name node_modules -prune -exec");
		assert.ok(!dockerfile.includes("git init"));
		assert.ok(!dockerfile.includes("-delete"));
		assert.ok(!dockerfile.includes("FETCH_IMAGE"));
		assert.ok(!build.includes("hobo-ci-deps-fetch"));
		assert.ok(!dockerfile.split("AS final")[1]?.includes("RUN pnpm fetch"));
	});

	it("partitions the store in the install RUN into reproducible linked layers and a residual layer", () => {
		assert.equal(dockerfile.match(/^RUN --network=none/gm)?.length, 1);
		const installRun = dockerfile.slice(
			dockerfile.indexOf("RUN --network=none"),
			dockerfile.indexOf("FROM ${TOOLCHAIN_IMAGE} AS final"),
		);
		includes(
			installRun,
			"node --experimental-strip-types scripts/ci/deps-layer-buckets.mts partition",
		);
		includes(installRun, '-exec touch -h -d "@${SOURCE_DATE_EPOCH}" {} +');
		includes(installRun, 'cp -al "$source" "$target"');
		const move = installRun.indexOf("'set -e; for source do");
		const partition = installRun.indexOf(
			"node --experimental-strip-types scripts/ci/deps-layer-buckets.mts partition",
		);
		const touch = installRun.indexOf(
			'-exec touch -h -d "@${SOURCE_DATE_EPOCH}" {} +',
		);
		assert.ok(move > -1);
		assert.ok(partition > move);
		assert.ok(touch > partition);
		assert.equal(
			dockerfile.match(/^COPY --link --from=install --chown=1000:1000/gm)
				?.length,
			64,
		);
		includes(dockerfile, "/opt/hobo-deps-buckets/00/");
		includes(dockerfile, "/opt/hobo-deps-buckets/63/");
		includes(
			dockerfile,
			"COPY --from=install --chown=1000:1000 /opt/hobo-deps/ /opt/hobo-deps/",
		);
		includes(
			build,
			"node --experimental-strip-types scripts/ci/deps-layer-buckets.mts --check",
		);
		includes(build, "build_command=(docker build)");
		includes(build, "prune_command=(docker builder prune)");
		assert.ok(!build.includes("--load"));
		assert.ok(!build.includes("docker buildx create"));
		assert.ok(!build.includes("--builder"));
		includes(build, "rewrite_args=(--rewrite-timestamp=true)");
		includes(build, 'build_help="$(docker build --help 2>/dev/null)"');
		includes(build, "grep -q -- '--rewrite-timestamp'");
	});

	it("creates the install payload as root before the uid-1000 install stage", () => {
		const fetch = dockerfile.split("FROM fetch AS install")[0];
		assert.ok(fetch);
		const rootStep = fetch.indexOf("USER root");
		const create = fetch.indexOf(
			"RUN mkdir -p /pnpm-store /opt/actions-runner/_hobo_work/HoBo/HoBo /opt/hobo-deps /opt/hobo-deps-buckets \\",
		);
		const ownership = fetch.indexOf(
			"&& chown -R 1000:1000 /pnpm-store /opt/actions-runner/_hobo_work /opt/hobo-deps /opt/hobo-deps-buckets",
			create,
		);
		const installUser = fetch.indexOf("USER 1000:1000", ownership);
		assert.ok(rootStep > -1);
		assert.ok(create > rootStep);
		assert.ok(ownership > create);
		assert.ok(installUser > ownership);
		includes(dockerfile, "'set -e; for source do");
	});

	it("creates an owned payload destination without creating a work dir", () => {
		const final = dockerfile.split("FROM ${TOOLCHAIN_IMAGE} AS final")[1];
		assert.ok(final);
		const ownership = final.indexOf(
			"RUN install -d -o 1000 -g 1000 /opt/hobo-deps",
		);
		const copy = final.indexOf(
			"COPY --from=install --chown=1000:1000 /opt/hobo-deps/ /opt/hobo-deps/",
		);
		const chown = final.indexOf(
			"RUN chown 1000:1000 /opt/hobo-deps /opt/hobo-deps/node_modules /opt/hobo-deps/node_modules/.pnpm",
		);
		assert.ok(ownership > -1);
		assert.ok(copy > ownership);
		assert.ok(chown > copy);
		assert.ok(!final.includes("_hobo_work"));
		assert.ok(!final.includes("WORKDIR"));
		includes(final.slice(0, ownership), "USER root");
	});

	it("records toolchain, payload key and reproducible epoch without a git skeleton", () => {
		includes(dockerfile, "LABEL hobo.ci.deps-key=${DEPS_KEY}");
		includes(dockerfile, "hobo.ci.toolchain=${TOOLCHAIN_VERSION}");
		includes(dockerfile, "ENV SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}");
		includes(dockerfile, "ENV npm_config_store_dir=/pnpm-store");
		includes(dockerfile, "npm_config_package_import_method=copy");
		const install = dockerfile.slice(
			dockerfile.indexOf("FROM fetch AS install"),
			dockerfile.indexOf("FROM ${TOOLCHAIN_IMAGE} AS final"),
		);
		includes(install, "npm_config_package_import_method=hardlink");
		includes(dockerfile, "/opt/hobo-deps/.hobo-ci-deps-key");
		assert.ok(!dockerfile.includes("remote.origin.url"));
		includes(build, "epoch=0");
		includes(build, 'candidate="hobo-ci-deps:${key}"');
	});

	it("falls back to the local worker toolchain and keys the candidate with it", () => {
		const computed = build.indexOf(
			'toolchain="$(node --no-warnings scripts/ci/runner-image-version.mts)"',
		);
		const ensure = build.indexOf("scripts/ci/ensure-ci-worker-image.mts");
		const fallback = build.indexOf(
			"docker image inspect hobo-ci-worker:local --format",
		);
		const key = build.indexOf('--toolchain "${toolchain}"');
		assert.ok(computed > -1);
		assert.ok(ensure > computed);
		assert.ok(fallback > ensure);
		assert.ok(key > fallback);
		includes(build, "^hobo-ci-worker:(v[0-9a-f]{12})$");
		includes(build, "Using toolchain image");
	});

	it("uses the remote toolchain only when a local headroom helper exists", () => {
		const start = build.indexOf(
			'toolchain="$(node --no-warnings scripts/ci/runner-image-version.mts)"',
		);
		const end = build.indexOf('if [[ "$base" != ghcr.io/* ]]', start);
		assert.ok(start >= 0 && end > start);
		const bin = mkdtempSync(join(tmpdir(), "hobo-deps-remote-toolchain-"));
		const calls = join(bin, "calls");
		writeFileSync(join(bin, "timeout"), '#!/bin/sh\nshift\nexec "$@"\n', {
			mode: 0o755,
		});
		writeFileSync(
			join(bin, "docker"),
			[
				"#!/bin/sh",
				'if [ "$1 $2 $3" = "image inspect hobo-ci-worker:local" ]; then [ "$LOCAL_HELPER" = yes ]; exit; fi',
				"exit 1",
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		writeFileSync(
			join(bin, "node"),
			[
				"#!/bin/sh",
				'case "$*" in',
				"  *ci/runner-image-version.mts*) echo v123456789abc ;;",
				`  *--published-digest*) echo ghcr.io/hobo-labs/hobo/hobo-ci-worker@sha256:${"a".repeat(64)} ;;`,
				`  *ensure-ci-worker-image.mts*) echo ensure >> "${calls}" ;;`,
				"  *) exit 1 ;;",
				"esac",
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		const run = (localHelper: string) =>
			spawnSync(
				"bash",
				[
					"-c",
					[
						"set -euo pipefail",
						build.slice(start, end),
						'printf "base=%s helper=%s\\n" "$base" "$headroom_sample_image"',
					].join("\n"),
				],
				{
					encoding: "utf8",
					env: {
						...process.env,
						PATH: `${bin}:${process.env.PATH ?? ""}`,
						GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
						GITHUB_TOKEN: "token-for-test",
						LOCAL_HELPER: localHelper,
					},
				},
			);
		try {
			const missing = run("no");
			assert.equal(missing.status, 0, missing.stderr);
			assert.match(
				missing.stdout,
				/base=hobo-ci-worker:v123456789abc helper=hobo-ci-worker:v123456789abc/u,
			);
			assert.equal(readFileSync(calls, "utf8").trim(), "ensure");
			writeFileSync(calls, "");
			const present = run("yes");
			assert.equal(present.status, 0, present.stderr);
			assert.match(
				present.stdout,
				/base=ghcr\.io\/hobo-labs\/hobo\/hobo-ci-worker@sha256:[a-f0-9]{64} helper=hobo-ci-worker:local/u,
			);
			assert.equal(readFileSync(calls, "utf8"), "");
		} finally {
			rmSync(bin, { recursive: true, force: true });
		}
	});

	it("returns on a keyed or matching-local hit without building", () => {
		const localKey = build.indexOf("local_key=");
		const restore = build.indexOf('docker tag hobo-ci-deps:local "$candidate"');
		const hit = build.indexOf('if docker image inspect "$candidate"', restore);
		const exit = build.indexOf("exit 0", hit);
		const buildCommand = build.indexOf('"${build_command[@]}" \\');
		assert.ok(localKey > -1);
		assert.ok(restore > localKey);
		assert.ok(hit > restore);
		assert.ok(exit > hit);
		assert.ok(buildCommand > exit);
		includes(build, '[ "$local_key" = "$key" ]');
	});

	it("imports the registry cache and exports it on publisher builds only with containerd", () => {
		includes(build, "deps_uses_containerd_image_store()");
		includes(build, "deps_build_supports_registry_cache()");
		includes(build, "docker info --format '{{json .DriverStatus}}'");
		includes(build, "*io.containerd.snapshotter*");
		includes(build, "grep -q -- '--cache-to'");
		const detection = build.indexOf(
			"if deps_uses_containerd_image_store && deps_build_supports_registry_cache; then",
		);
		const cacheImport = build.indexOf(
			'cache_args=(--cache-from "type=registry,ref=ghcr.io/${GITHUB_REPOSITORY,,}/hobo-ci-deps:buildcache")',
		);
		const cacheExport = build.indexOf(
			'cache_args+=(--cache-to "type=registry,ref=ghcr.io/${GITHUB_REPOSITORY,,}/hobo-ci-deps:buildcache,mode=min")',
		);
		assert.ok(detection > -1);
		assert.ok(cacheImport > detection);
		assert.ok(cacheExport > cacheImport);
		includes(
			build,
			'if [[ "${HOBO_CI_DEPS_EXPORT_BUILDCACHE:-0}" == "1" ]]; then',
		);
		includes(build, '"${cache_args[@]}"');
		includes(
			build,
			"deps registry cache import skipped: docker build lacks --cache-to",
		);
		includes(build, "deps registry cache import skipped: classic image store");
	});

	it("stages the link verification script in the deps context for mount verify", () => {
		const key = read("scripts/lib/deps-key.mts");
		includes(
			key,
			'export const DEPS_LAYER_SCRIPT_PATH = "scripts/ci/deps-layer.mts"',
		);
		includes(key, "DEPS_LAYER_BUCKET_SCRIPT_PATH,");
		includes(key, "DEPS_LAYER_SCRIPT_PATH,");
		const bucket = key.indexOf("DEPS_LAYER_BUCKET_SCRIPT_PATH,");
		const link = key.lastIndexOf("DEPS_LAYER_SCRIPT_PATH,");
		assert.ok(bucket > -1);
		assert.ok(link > bucket);
	});

	it("stages the link verification script outside the Docker build context", () => {
		includes(build, 'verification="$(mktemp -d)"');
		includes(build, 'rm -rf "$context" "$verification" "$contract_log"');
		includes(build, 'cp -a "$context/." "$verification/"');
		includes(
			build,
			'mkdir -p "$verification/scripts/ci" "$verification/scripts/lib"',
		);
		includes(
			build,
			'cp scripts/ci/deps-layer.mts "$verification/scripts/ci/deps-layer.mts"',
		);
		includes(build, 'tar -C "$verification" -cf - .');
		assert.ok(!build.includes('tar -C "$context" -cf - .'));
	});

	it("stages every local module the link verification script imports", () => {
		const linkScript = read("scripts/ci/deps-layer.mts");
		const imports = [
			...linkScript.matchAll(/from "(\.\.?\/[^"]+\.mts)"/gu),
		].map((match) => join("scripts/ci", match[1] ?? ""));
		assert.ok(imports.length > 0);
		for (const path of imports) {
			includes(build, `cp ${path} "$verification/${path}"`);
			assert.ok(
				depsContextPaths(root).includes(path),
				`${path} is staged for the mounted-job contract`,
			);
		}
	});

	it("requires an up-to-date offline contract before promoting a new build", () => {
		includes(
			build,
			"pnpm install --frozen-lockfile --offline --config.confirmModulesPurge=false",
		);
		includes(build, "-e npm_config_ignore_scripts=true");
		includes(build, "--tmpfs /pnpm-store:rw,uid=1000,gid=1000,mode=0755");
		const contract = build.indexOf("grep -q 'Already up to date'");
		const mount = build.lastIndexOf("verify_mount_contract");
		const promote = build.lastIndexOf(
			'docker tag "$candidate" hobo-ci-deps:local',
		);
		assert.ok(contract > -1);
		assert.ok(mount > contract);
		assert.ok(promote > mount);
		includes(build, "scripts/test/ci-deps-image-mount.test.ts");
		includes(build, "--import ./scripts/lib/ts-source-resolve.mts");
		assert.doesNotMatch(build, /(?<![.\w])tsx\b/);
		includes(build, "--no-promote");
	});

	it("guards Docker inode and disk headroom before a deps rebuild", () => {
		includes(build, "deps-build-headroom-defaults.mts");
		includes(build, "HOBO_CI_DEPS_BUILD_INODE_HEADROOM:-");
		includes(build, "HOBO_CI_DEPS_BUILD_BYTE_HEADROOM:-");
		includes(build, "invalid HOBO_CI_DEPS_BUILD_INODE_HEADROOM");
		includes(build, "invalid HOBO_CI_DEPS_BUILD_BYTE_HEADROOM");
		includes(build, "scripts/lib/deps-build-headroom.mts");
		includes(build, "df --output=iavail");
		includes(build, "df -B1 --output=avail");
		assert.ok(!build.includes("df -P --output"));
		includes(build, "resolve_deps_headroom_sample_path");
		includes(build, "HOBO_CI_HOST_JOB_DIRECTORY");
		includes(build, "docker_data_root_device");
		includes(build, "ensure_deps_build_headroom");
		includes(build, "docker builder prune -f --keep-storage");
		includes(
			build,
			"refusing deps rebuild: Docker data root still below headroom after builder prune",
		);
		includes(build, "cannot sample Docker data root for deps build headroom");
		includes(build, "sample_docker_headroom_via_host");
		includes(build, "host:");
		includes(build, "no device-matched bind mount");
		assert.ok(!build.includes("docker image prune -af"));
		assert.ok(!build.includes("docker image prune -a"));
		const guard = build.indexOf("ensure_deps_build_headroom");
		const call = build.lastIndexOf("ensure_deps_build_headroom");
		const buildCommand = build.indexOf('"${build_command[@]}" \\');
		const preBuildGc = build.indexOf(
			'scripts/ci/runner-image-gc.mts "$candidate" || true',
		);
		assert.ok(guard > -1);
		assert.ok(call > guard);
		assert.ok(buildCommand > call);
		assert.ok(preBuildGc > -1);
		assert.ok(preBuildGc < call);
	});

	it("lets the worker cap build and verification memory", () => {
		includes(
			build,
			'docker_memory_args=(--memory "${HOBO_CI_DEPS_BUILD_MEMORY_MB}m")',
		);
		assert.equal(build.split('"${docker_memory_args[@]}"').length, 3);
		includes(build, "invalid HOBO_CI_DEPS_BUILD_MEMORY_MB");
	});

	it("collects old keyed and fetch images through the tested selection helper", () => {
		const gc = read("scripts/ci/runner-image-gc.mts");
		const command =
			'node --experimental-strip-types --no-warnings scripts/ci/runner-image-gc.mts "$candidate"';
		assert.equal(build.split(command).length, 4);
		includes(
			gc,
			"selectWorkerImagesForDeletion(inventoryWithUsage, currentDepsTag)",
		);
		includes(gc, '"{{.Image}}"');
		includes(gc, '["image", "prune", "-f"]');
		const promote = build.lastIndexOf(
			'docker tag "$candidate" hobo-ci-deps:local',
		);
		assert.ok(build.lastIndexOf(command) > promote);
	});

	it("tries GHCR before building a missing toolchain and revalidates it", () => {
		const pull = toolchainBuild.indexOf('docker pull "${published}"');
		const nativeBuild = toolchainBuild.indexOf("docker build --build-arg");
		assert.ok(pull > -1);
		assert.ok(pull < nativeBuild);
		includes(
			toolchainBuild,
			'repository="${GITHUB_REPOSITORY:-Hobo-Labs/HoBo}"',
		);
		includes(toolchainBuild, "if promote_candidate; then");
		includes(toolchainBuild, 'if [[ -n "${GHCR_TOKEN:-}" ]]; then');
		includes(
			toolchainBuild,
			"GHCR_TOKEN is unavailable; skipping published runner image pull",
		);
	});
});

describe("CI deps workflow contract", () => {
	const workflow = read("scripts/test/fixtures/legacy-hobo-fabric.yml");
	const lane = read("scripts/ci/lanes/ci-deps-image.sh");
	const scopeScript = read("scripts/ci/lanes/ci-deps-image.scope.sh");
	const laneJson = read("scripts/ci/lanes/ci-deps-image.json");
	const laneDefinition = parseLane(laneJson, "ci-deps-image.json");
	const jobBlock = (id: string) => {
		const start = workflow.indexOf(`\n  ${id}:\n`);
		assert.ok(start > -1, `missing job ${id}`);
		const next = workflow.slice(start + 1).search(/\n {2}[A-Za-z0-9_-]+:\n/u);
		return workflow.slice(start + 1, next < 0 ? undefined : start + 1 + next);
	};
	const bucketJob = jobBlock(
		elevated(laneDefinition) ? "lanes-privileged" : "lanes",
	);
	const laneBucket = read(".github/workflows/lane-bucket.yml");
	const laneJob = laneBucket.slice(laneBucket.indexOf("\n  lane:\n") + 1);
	const planStart = workflow.indexOf("  main-gate-plan:");
	const plan = workflow.slice(
		planStart,
		workflow.indexOf("  main-gate:", planStart),
	);
	const planVerifyCondition =
		"if: steps.deps-current.outputs.current != 'true' && steps.deps-source.outputs.source != 'defer'";
	const scopeRun = (env: Record<string, string>) =>
		spawnSync("bash", [join(root, "scripts/ci/lanes/ci-deps-image.scope.sh")], {
			cwd: root,
			env: { ...process.env, CI_BASE: "", ...env },
			encoding: "utf8",
		});

	// A cluster runner has no worker image. build-deps.sh then asks
	// ensure-ci-worker-image for it, which pulls the published image only when
	// it is handed a token; without one it rebuilds the base image from Debian
	// and ran out its 600 s budget on a pull request.
	it("hands the build step the token it needs to pull the published worker image", () => {
		includes(lane, "set -euo pipefail");
		includes(
			lane,
			"HOBO_CI_DEPS_VALIDATE_ONLY=1 \\\n    bash packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/build-deps.sh --no-promote",
		);
		assert.deepEqual(laneDefinition.privileged?.permissions, {
			contents: "read",
			packages: "read",
		});
		includes(bucketJob, "      packages: read\n");
		includes(laneJob, "      GHCR_TOKEN: ${{ github.token }}\n");
		includes(build, 'export GITHUB_TOKEN="${GITHUB_TOKEN:-${GHCR_TOKEN:-}}"');
	});

	it("logs in before resolving and builds PR misses without writing GHCR", () => {
		assert.equal(laneDefinition.name, "CI deps layer (pnpm)");
		assert.equal(laneDefinition.needs.install, false);
		assert.equal(laneDefinition.needs.docker, true);
		includes(lane, "bash scripts/ci/lanes/ci-deps-image.scope.sh || exit $?");
		includes(lane, 'key="$(node --no-warnings scripts/ci/deps-key.mts)"');
		includes(
			lane,
			"bash packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/build-deps.sh --no-promote",
		);
		includes(
			lane,
			`trap 'docker image rm "$candidate" >/dev/null 2>&1 || true' EXIT`,
		);
		for (const text of [lane, scopeScript, laneJson]) {
			assert.ok(!text.includes("docker push"));
			assert.ok(!text.includes("--cache-to"));
			assert.ok(!text.includes('"write"'));
		}
		assert.ok(!elevated(laneDefinition));
		assert.deepEqual(Object.fromEntries(BUCKET_PERMISSIONS), {
			contents: "read",
			packages: "read",
		});
		const permissions = bucketJob.match(/^ {4}permissions:\n((?: {6}.+\n)+)/mu);
		assert.equal(
			permissions?.[1],
			"      contents: read\n      packages: read\n",
		);
		const current = lane.indexOf("docker image inspect hobo-ci-deps:local");
		const resolveImage = lane.indexOf('if docker image inspect "$candidate"');
		const buildStep = lane.indexOf("build-deps.sh --no-promote");
		assert.ok(current > -1);
		assert.ok(resolveImage > current);
		assert.ok(buildStep > resolveImage);
		assert.ok(!lane.includes("docker login"));
		assert.equal(laneDefinition.needs.docker, true);
		const login = laneJob.indexOf(
			'      - name: Log in to GHCR for image lanes\n        if: inputs.docker\n        run: printf \'%s\' "$GHCR_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin\n',
		);
		const runLanes = laneJob.indexOf("      - name: Run lanes\n");
		assert.ok(login > -1);
		assert.ok(runLanes > login);
	});

	it("runs from manual verification and never promotes", () => {
		assert.deepEqual(laneDefinition.events, ["workflow_dispatch"]);
		assert.equal(scopeRun({ EVENT_NAME: "workflow_dispatch" }).status, 0);
		for (const event of ["merge_group", "push"])
			assert.equal(scopeRun({ EVENT_NAME: event }).status, 78, event);
		assert.equal(scopeRun({ EVENT_NAME: "pull_request" }).status, 0);
		assert.equal(laneDefinition.turbo, false);
		assert.equal(laneDefinition.needs.docker, true);
		assert.deepEqual(relayRequest(laneDefinition.needs.docker), {
			github: "ubuntu-latest",
		});
		assert.ok(!bucketJob.includes("relay-github:"));
		includes(laneJob, `    runs-on: ${relayRunsOn("relay-lane")}\n`);
		assert.ok(!workflow.includes("box_runner"));
		assert.ok(!workflow.includes("ROUTE_DOCKER_RUNNER"));
		for (const block of [bucketJob, laneJob])
			assert.ok(!block.includes("needs.route.outputs.tier"));
		assert.ok(!lane.includes("ROUTE_TIER"));
		assert.ok(!lane.includes("vars."));
		assert.ok(!lane.includes('docker tag "$candidate" hobo-ci-deps:local'));
		assert.ok(!lane.toLowerCase().includes("promote verified"));
		assert.ok(!lane.includes("$GITHUB_OUTPUT"));
		assert.ok(!lane.includes("$GITHUB_ENV"));
	});

	it("reuses local or GHCR hits without building, on pull requests and on main", () => {
		for (const [name, block] of [
			["ci-deps-image lane", lane],
			["main-gate-plan", plan],
		] as const) {
			const local = block.indexOf('if docker image inspect "$candidate"');
			const manifest = block.indexOf('docker manifest inspect "$remote"');
			const pull = block.indexOf('docker pull "$remote"');
			assert.ok(local > -1, name);
			assert.ok(manifest > local, name);
			assert.ok(pull > manifest, name);
			assert.ok(
				!block.includes('if [ "${{ github.event_name }}" != "pull_request" ]'),
				name,
			);
		}
		assert.ok(
			lane.indexOf('if [ "$source" = "build" ]; then') >
				lane.indexOf('docker pull "$remote"'),
		);
		assert.ok(
			lane.indexOf("build-deps.sh --no-promote") >
				lane.indexOf('if [ "$source" = "build" ]; then'),
		);
		includes(
			lane,
			'if [ "$actual" = "$key" ]; then\n  echo "hobo-ci-deps:local already carries deps key ${key}"\n  exit 0\nfi',
		);
		includes(plan, planVerifyCondition);
		includes(
			plan,
			'node --experimental-strip-types --no-warnings scripts/ci/runner-image-gc.mts "$candidate"',
		);
	});

	it("defers a main miss without building, verifying, or promoting", () => {
		assert.ok(!plan.includes("build-deps.sh"));
		includes(plan, "source=defer");
		includes(
			plan,
			"Key miss deferred to CI deps image publisher and the daemon ensure loop; no rebuild here",
		);
		const verify = plan.indexOf("- name: Verify deps image under job mount");
		const promote = plan.indexOf("- name: Promote verified deps image");
		assert.ok(verify > -1);
		assert.ok(promote > verify);
		assert.equal(plan.split(planVerifyCondition).length, 3);
	});

	it("promotes on main only from the box, whose Docker context job containers start from", () => {
		const current = plan.indexOf("- name: Check current local deps image");
		const login = plan.indexOf("- name: Login to GHCR for read-only cache");
		assert.ok(current > -1);
		assert.ok(login > current);
		const step = plan.slice(current, login);
		// An ARC pod has Docker but not the box's images: it pulled several GB
		// for a tag no job container reads.
		includes(step, 'if [ "${HOBO_CI_PNPM_STORE_MOUNTED:-}" != "1" ]; then');
		includes(step, 'echo "current=true" >> "$GITHUB_OUTPUT"');
		includes(plan, "packages: read");
		assert.ok(!plan.includes("packages: write"));
		assert.ok(!plan.includes("docker push"));
	});

	it("proves every candidate under a job mount before promotion", () => {
		const mountCommand =
			"node --experimental-strip-types --no-warnings --import ./scripts/lib/ts-source-resolve.mts --test scripts/test/ci-deps-image-mount.test.ts";
		const buildStep = lane.indexOf("build-deps.sh --no-promote");
		const mount = lane.indexOf(mountCommand);
		assert.ok(buildStep > -1);
		assert.ok(mount > buildStep);
		includes(
			lane,
			'if [ "$source" != "build" ]; then\n  HOBO_CI_DEPS_MOUNT_CONTRACT=1 HOBO_CI_DEPS_IMAGE="$candidate" HOBO_CI_DEPS_LAYER="$key" \\\n',
		);
		const planMount = plan.indexOf("- name: Verify deps image under job mount");
		const planPromote = plan.indexOf("- name: Promote verified deps image");
		assert.ok(planMount > -1);
		assert.ok(planPromote > planMount);
		includes(plan, "HOBO_CI_DEPS_MOUNT_CONTRACT: '1'");
		for (const block of [lane, plan]) {
			includes(block, mountCommand);
			assert.doesNotMatch(block, /(?<![.\w])tsx\b/);
		}
	});

	it("loads the mount contract without an install and scopes every file it loads", () => {
		assert.equal(laneDefinition.needs.install, false);
		const entry = "scripts/test/ci-deps-image-mount.test.ts";
		const hook = "scripts/lib/ts-source-resolve.mts";
		const graph = new Set<string>();
		const packages: string[] = [];
		const pending = [entry, hook];
		for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
			if (graph.has(path)) continue;
			graph.add(path);
			const specifiers = [
				...read(path).matchAll(
					/(?:\bfrom\s+|\bimport\s*\(\s*|^import\s+)"([^"]+)"/gmu,
				),
			].map((match) => match[1] ?? "");
			for (const specifier of specifiers) {
				if (specifier.startsWith("node:")) continue;
				if (!specifier.startsWith(".")) {
					packages.push(`${path}: ${specifier}`);
					continue;
				}
				// The same fallback ts-source-resolve.mts applies: a NodeNext `.js`
				// specifier names a sibling `.ts` source.
				const target = resolve(root, dirname(path), specifier);
				const source = existsSync(target)
					? target
					: `${target.slice(0, -".js".length)}.ts`;
				pending.push(relative(root, source));
			}
		}
		assert.deepEqual(packages, [], "package imports in a no-install lane");
		assert.ok(graph.has(WORKER_STORAGE_FS));

		const scoped = [
			...scopeScript.matchAll(/^\s+([\w./-]+)(?: \\|\)")$/gmu),
		].map((match) => match[1] ?? "");
		assert.ok(scoped.length > 0);
		for (const path of graph) {
			assert.ok(
				scoped.some((entry) => path === entry || path.startsWith(`${entry}/`)),
				`${path} is loaded by the mount contract but a PR that changes it skips the lane`,
			);
			assert.ok(
				matchesAny(path, laneDefinition.paths ?? []),
				`${path} is loaded by the mount contract but the lane plan skips a PR that changes it`,
			);
		}

		const bare = mkdtempSync(join(tmpdir(), "hobo-deps-mount-imports-"));
		try {
			for (const path of graph) {
				mkdirSync(dirname(join(bare, path)), { recursive: true });
				cpSync(join(root, path), join(bare, path));
			}
			const { HOBO_CI_DEPS_MOUNT_CONTRACT: _contract, ...env } = process.env;
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--no-warnings",
					"--import",
					`./${hook}`,
					"--test",
					entry,
				],
				{ cwd: bare, env, encoding: "utf8" },
			);
			assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
	});

	it("keeps the deps image off Main's S0 job and the lanes that run beside it, and names the jobs that do wait for it", () => {
		const jobs = new Map<string, { needs: string[]; block: string }>();
		const lines = workflow.slice(workflow.indexOf("\njobs:\n")).split("\n");
		const starts = lines.flatMap((line, index) =>
			/^ {2}[A-Za-z0-9_-]+:$/u.test(line) ? [index] : [],
		);
		for (const [position, startIndex] of starts.entries()) {
			const block = lines.slice(startIndex, starts[position + 1]).join("\n");
			const declared = block.match(/^ {4}needs: (.+)$/mu)?.[1] ?? "";
			jobs.set((lines[startIndex] ?? "").trim().slice(0, -1), {
				needs: declared
					.replace(/^\[|\]$/gu, "")
					.split(",")
					.map((name) => name.trim())
					.filter((name) => name !== ""),
				block,
			});
		}
		const job = (id: string) => {
			const found = jobs.get(id);
			assert.ok(found, `missing job ${id}`);
			return found;
		};
		const waitsFor = (id: string): Set<string> => {
			const seen = new Set<string>();
			const pending = [...job(id).needs];
			for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
				if (seen.has(next)) continue;
				seen.add(next);
				pending.push(...job(next).needs);
			}
			return seen;
		};

		assert.ok(!jobs.has("ci-deps-image"));
		assert.deepEqual(
			[...jobs]
				.filter(([, { needs }]) => needs.includes("ci-deps-image"))
				.map(([id]) => id),
			[],
		);
		assert.deepEqual(job("lanes").needs, ["route"]);
		assert.deepEqual(job("lanes-privileged").needs, ["route"]);
		for (const id of ["workspace-tests", "pr-gate-validation", "pr-affected"]) {
			const other = parseLane(
				read(`scripts/ci/lanes/${id}.json`),
				`${id}.json`,
			);
			assert.equal(elevated(other), elevated(laneDefinition), id);
		}
		assert.deepEqual(job("pr-gate").needs, [
			"relay-pr-gate",
			"route",
			"lanes",
			"lanes-privileged",
		]);

		for (const id of ["main-gate", "main_workspace_tests", "main_gate_finish"])
			for (const waited of waitsFor(id))
				assert.ok(
					!["lanes", "lanes-privileged"].includes(waited),
					`${id} waits for ${waited}`,
				);
		assert.deepEqual(job("main-gate").needs, [
			"relay-main-gate",
			"route",
			"ci-runner-image",
			"agent-plugin-provenance",
		]);
		assert.ok(!job("main-gate").block.includes("ci-deps-image"));
		includes(job("main-gate").block, "uses: $/.github/actions/deps-layer");
		includes(
			job("main-gate").block,
			"expected-key: ${{ steps.deps-expected-key.outputs.key }}",
		);
		includes(
			job("main-gate").block,
			"force-install: ${{ github.event_name == 'schedule' }}",
		);

		assert.deepEqual(job("main-gate-plan").needs, [
			"relay-main-gate-plan",
			"route",
			"ci-runner-image",
		]);
		assert.deepEqual(job("main_workspace_tests").needs, [
			"relay-main_workspace_tests",
			"route",
			"ci-runner-image",
			"main-gate-plan",
		]);
		includes(job("main-gate-plan").block, "Promote verified deps image");
		// A shard installs on a layer miss, so a deferred promotion costs time,
		// never correctness.
		for (const id of ["relay-main_workspace_tests"]) {
			assert.match(job(id).block, /^ {4}if: >-\n {6}!cancelled\(\) && /mu, id);
		}
		includes(job("main_workspace_tests").block, "Check deps layer match");
		includes(
			job("main_workspace_tests").block,
			"steps.deps-layer.outputs.match != 'true'",
		);
	});
});

describe("CI deps mount probe contract", () => {
	it("mount verify imports worker-storage-fs only (not storage-admission)", () => {
		const mount = read(MOUNT_TEST);
		includes(mount, WORKER_STORAGE_FS);
		assert.ok(
			!mount.includes(STORAGE_ADMISSION),
			"mount verify must not load storage-admission (zod and admission graph)",
		);
	});

	it("worker-storage-fs imports only node built-ins and its own siblings", () => {
		// A sibling module is loaded from the checkout like this file; the graph
		// test above holds every file it reaches to node built-ins and to the
		// job's scope. A package import would need an install the job lacks.
		for (const specifier of importSpecifiers(read(WORKER_STORAGE_FS))) {
			assert.match(
				specifier,
				/^(?:node:|\.\/[\w-]+\.js$)/u,
				`worker-storage-fs must not import ${specifier}`,
			);
		}
	});

	it("host-capacity stays node-only when present (safe for future mount probes)", () => {
		if (!existsSync(join(root, HOST_CAPACITY))) return;
		for (const specifier of importSpecifiers(read(HOST_CAPACITY))) {
			assert.match(
				specifier,
				/^node:/u,
				`host-capacity must not import ${specifier} on the mount path`,
			);
		}
	});

	it("storage-admission mount probe runs with no workspace node_modules", () => {
		const probeCwd = mkdtempSync(join(tmpdir(), "hobo-deps-mount-probe-"));
		const jobDir = join(probeCwd, "hobo-00000000-0000-4000-8000-000000000099");
		try {
			const modulePath = join(root, WORKER_STORAGE_FS);
			const result = spawnSync(
				process.execPath,
				[
					"--experimental-strip-types",
					"--import",
					join(root, "scripts/lib/ts-source-resolve.mts"),
					"-e",
					// The worker hands each job directory to uid/gid 1000. Only root may
					// chown to another uid: on a GitHub-hosted runner the tests run as
					// `runner`, so there the probe records the owner the module asks
					// for and chowns to its own uid/gid instead (a chown it may make).
					[
						`import { chown, mkdir } from "node:fs/promises";`,
						`import { createNodeWorkerStorageFileSystem } from ${JSON.stringify(modulePath)};`,
						"const asRoot = process.getuid() === 0;",
						"const owners = [];",
						"const recordingChown = async (path, uid, gid) => {",
						"owners.push([path, uid, gid]);",
						"await chown(path, asRoot ? uid : process.getuid(), asRoot ? gid : process.getgid());",
						"};",
						`await createNodeWorkerStorageFileSystem({ chown: recordingChown, mkdir }).prepareJobDirectory(${JSON.stringify(jobDir)});`,
						"process.stdout.write(JSON.stringify(owners));",
					].join(" "),
				],
				{
					cwd: probeCwd,
					env: {
						PATH: process.env.PATH ?? "",
						HOME: process.env.HOME ?? "",
						USER: process.env.USER ?? "",
						LANG: process.env.LANG ?? "C.UTF-8",
					},
					encoding: "utf8",
				},
			);
			const combined = `${result.stdout}\n${result.stderr}`;
			assert.equal(result.status, 0, combined);
			assert.doesNotMatch(combined, /ERR_MODULE_NOT_FOUND.*['"]zod['"]/u);
			assert.ok(existsSync(join(jobDir, "HoBo", "HoBo")));
			assert.deepEqual(JSON.parse(result.stdout), [
				[join(jobDir, "HoBo"), 1000, 1000],
				[join(jobDir, "HoBo", "HoBo"), 1000, 1000],
				[jobDir, 1000, 1000],
			]);
			if (process.getuid?.() === 0) {
				assert.equal(statSync(join(jobDir, "HoBo", "HoBo")).uid, 1000);
			}
		} finally {
			rmSync(probeCwd, { recursive: true, force: true });
		}
	});
});

describe("CI deps publisher contract", () => {
	const workflow = read(".github/workflows/ci-deps-publish.yml");
	const publish = read(
		"packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/publish-deps.sh",
	);

	function publishOn(scenario: string) {
		return spawnSync(
			"bash",
			[
				"-c",
				`
node() {
  case "$*" in
    *deps-key.mts*) echo test-key ;;
    *deps-build-headroom-defaults.mts*) echo "210000 25984552141" ;;
    *wait-deps-build-window.mts*) return 0 ;;
    *) command node "$@" ;;
  esac
}
df() {
  echo 'IFree Avail'
  case "$SCENARIO" in
    bytes) echo '900000 109' ;;
    inodes) echo '12 94000000000' ;;
    *) echo '900000 94000000000' ;;
  esac
}
sudo() {
  case "$1" in
    rm) echo cleanup >&2 ;;
    test) [[ "$SCENARIO" != empty ]] ;;
    cat) if [[ "$SCENARIO" == malformed ]]; then echo '{'; else echo '{"features":{"other":true},"debug":true}'; fi ;;
    tee) cat >&2 ;;
    systemctl) echo restart >&2; restarted=1 ;;
    *) return 2 ;;
  esac
}
docker() {
  case "$1" in
    login) cat >/dev/null ;;
    manifest) [[ "$SCENARIO" == remote ]] ;;
    image) [[ "$SCENARIO" == local ]] ;;
    info)
      if [[ "$SCENARIO" == ready || ( "$restarted" == 1 && "$SCENARIO" != stuck ) ]]; then
        echo '[["driver-type","io.containerd.snapshotter.v1"]]'
      else
        echo '[]'
      fi ;;
    tag|push) echo "$1" >&2 ;;
    *) return 2 ;;
  esac
}
timeout() { while [[ "$1" == -* ]]; do shift; done; shift; "$@"; }
sleep() { echo wait >&2; }
bash() { echo build >&2; echo exported > "$HOBO_CI_DEPS_BUILDCACHE_EXPORTED_FILE"; }
restarted=0
source "$0"
`,
				join(
					root,
					"packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/publish-deps.sh",
				),
			],
			{
				encoding: "utf8",
				timeout: 5000,
				env: {
					PATH: process.env.PATH,
					SCENARIO: scenario,
					GITHUB_REPOSITORY: "test/repo",
					GITHUB_ACTOR: "test",
					GHCR_TOKEN: "fixture",
					RUNNER_ENVIRONMENT:
						scenario === "self-hosted" ? scenario : "github-hosted",
				},
			},
		);
	}

	it("switches only a cold hosted publisher to containerd before building", () => {
		for (const scenario of ["classic", "empty"]) {
			const result = publishOn(scenario);
			assert.equal(result.status, 0, result.stderr);
			const [config, ...steps] = result.stderr.trim().split("\n");
			assert.deepEqual(
				JSON.parse(config ?? ""),
				scenario === "classic"
					? {
							features: { other: true, "containerd-snapshotter": true },
							debug: true,
						}
					: { features: { "containerd-snapshotter": true } },
			);
			assert.deepEqual(steps, ["restart", "build", "tag", "push"]);
		}
	});

	it("leaves cache hits, active containerd and self-hosted daemons alone", () => {
		for (const scenario of ["remote", "local", "ready", "self-hosted"]) {
			const result = publishOn(scenario);
			assert.equal(result.status, 0, result.stderr);
			assert.equal(
				result.stderr,
				scenario === "remote"
					? ""
					: scenario === "local"
						? "tag\npush\n"
						: "build\ntag\npush\n",
			);
		}
	});

	it("refuses to build if Docker config is invalid or the driver never switches", () => {
		for (const scenario of ["malformed", "stuck"]) {
			const result = publishOn(scenario);
			assert.equal(result.status, 1, result.stderr);
			assert.doesNotMatch(result.stderr, /^(build|tag|push)$/mu);
			if (scenario === "malformed")
				assert.doesNotMatch(result.stderr, /^restart$/mu);
			else assert.match(result.stderr, /containerd image store/u);
		}
	});

	it("only frees hosted tools if disk or inode headroom is low", () => {
		for (const name of ["bytes", "inodes"]) {
			const result = publishOn(name);
			assert.equal(result.status, 0, result.stderr);
			assert.match(result.stderr, /^cleanup\n/);
		}
		assert.doesNotMatch(publishOn("classic").stderr, /cleanup/);
	});
	it("frees hosted runner disk before building, and only on GitHub-hosted runners", () => {
		const hosted = publish.indexOf(
			'if [ "${RUNNER_ENVIRONMENT:-}" = "github-hosted" ]; then',
		);
		const build = publish.indexOf("build-deps.sh");
		assert.ok(hosted > -1);
		assert.ok(build > hosted);
		for (const path of [
			"/usr/share/dotnet",
			"/usr/local/lib/android",
			"/opt/ghc",
			"/opt/hostedtoolcache/CodeQL",
		])
			includes(publish.slice(hosted, build), path);
		includes(publish, "df -h /");
	});

	it("runs after a finished main fabric run, green or failed, or manually", () => {
		includes(workflow, 'workflows: ["HoBo CI Fabric"]');
		includes(workflow, "types: [completed]");
		includes(workflow, "branches: [main]");
		includes(workflow, "workflow_dispatch:");
		includes(workflow, "timeout-minutes: 40");
		includes(workflow, "timeout-minutes: 20");
		includes(workflow, "cancel-in-progress: false");
		assert.equal(workflow.includes("cancel-in-progress: true"), false);
		includes(
			workflow,
			`contains(fromJSON('["success","failure"]'), github.event.workflow_run.conclusion)`,
		);
		assert.equal(
			workflow.includes("github.event.workflow_run.conclusion == 'success'"),
			false,
		);
		includes(
			workflow,
			"github.event.workflow_run.conclusion == 'cancelled' && 'cancelled' || github.event_name",
		);
		includes(workflow, "github.event.workflow_run.head_sha");
	});

	it("skips an existing GHCR tag and builds only after a confirmed miss", () => {
		includes(publish, 'export GITHUB_TOKEN="${GITHUB_TOKEN:-${GHCR_TOKEN:-}}"');
		includes(publish, 'key="$(node --no-warnings scripts/ci/deps-key.mts)"');
		includes(publish, 'candidate="hobo-ci-deps:${key}"');
		includes(publish, "docker image inspect hobo-ci-deps:local");
		includes(publish, '{{ index .Config.Labels "hobo.ci.deps-key" }}');
		includes(publish, 'source="hobo-ci-deps:local"');
		const login = publish.indexOf("docker login ghcr.io");
		const manifest = publish.indexOf('docker manifest inspect "$image"');
		const local = publish.indexOf("docker image inspect hobo-ci-deps:local");
		const depsLane = read("scripts/ci/lanes/ci-deps-image.sh");
		includes(
			depsLane,
			"HOBO_CI_DEPS_BUILD_WAIT_MS=300000 node --experimental-strip-types --no-warnings --import ./scripts/lib/ts-source-resolve.mts scripts/ci/wait-deps-build-window.mts",
		);
		includes(publish, "scripts/ci/wait-deps-build-window.mts");
		includes(
			publish,
			'HOBO_CI_DEPS_BUILD_WAIT_MS="${HOBO_CI_DEPS_BUILD_WAIT_MS:-300000}"',
		);
		includes(
			read("scripts/ci/wait-deps-build-window.mts"),
			"process.env.HOBO_CI_DEPS_BUILD_WAIT_MS ?? 300_000",
		);
		const build = publish.indexOf(
			"bash packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/build-deps.sh",
		);
		const tag = publish.indexOf('docker tag "$source" "$image"');
		const push = publish.indexOf("docker push");
		assert.ok(login > -1);
		assert.ok(manifest > login);
		assert.ok(local > manifest);
		assert.ok(build > local);
		assert.ok(tag > build);
		assert.ok(push > tag);
		includes(publish, "GHCR already has ${image}; skipping push");
		assert.ok(
			!publish.includes(
				"No local deps image for ${key}; skipping GHCR publish",
			),
		);
	});

	it("bounds the push and keeps the token on stdin", () => {
		includes(
			publish,
			"timeout --signal=TERM --kill-after=15s 240s docker push",
		);
		includes(
			publish,
			'printf \'%s\' "$GHCR_TOKEN" | docker login ghcr.io -u "${GITHUB_ACTOR:?GITHUB_ACTOR is required}" --password-stdin',
		);
		assert.ok(!publish.includes('echo "$GHCR_TOKEN"'));
		assert.ok(!publish.includes('echo "${{ secrets.GITHUB_TOKEN }}'));
	});

	it("exports mode=min during a fresh build and keeps the local-hit export fallback", () => {
		const freshBuild = publish.indexOf(
			'HOBO_CI_DEPS_BUILDCACHE_EXPORTED_FILE="$cache_export_marker"',
		);
		const push = publish.indexOf(
			"timeout --signal=TERM --kill-after=15s 240s docker push",
		);
		const exported = publish.indexOf(
			'if [ -s "$cache_export_marker" ] && deps_uses_containerd_image_store; then',
		);
		const detection = publish.indexOf(
			"if ! deps_uses_containerd_image_store; then",
		);
		const exportCache = publish.indexOf(
			'--cache-to "type=registry,ref=${cache_image},mode=min"',
		);
		assert.ok(freshBuild > -1);
		assert.ok(push > freshBuild);
		assert.ok(exported > push);
		assert.ok(detection > exported);
		assert.ok(exportCache > detection);
		assert.ok(
			build.indexOf("printf 'exported\\n' > \"$cache_exported_file\"") >
				build.indexOf('-t "$candidate" "$context"'),
		);
		includes(publish, "deps buildcache exported during the image build");
		includes(publish, "docker info --format '{{json .DriverStatus}}'");
		includes(publish, "*io.containerd.snapshotter*");
		includes(
			publish,
			"deps registry cache export skipped: classic image store",
		);
		includes(
			publish,
			"timeout --signal=TERM --kill-after=15s 120s docker buildx build",
		);
		includes(publish, '--cache-from "type=registry,ref=${cache_image}"');
		includes(publish, "if ! docker buildx version >/dev/null 2>&1; then");
		includes(
			publish,
			'buildx_help="$(docker buildx build --help 2>&1 || true)"',
		);
		includes(
			publish,
			"docker buildx is unavailable; skipping deps buildcache export",
		);
		assert.ok(
			!publish.includes(
				'if ! buildx_help="$(docker buildx build --help 2>/dev/null)"',
			),
		);
		includes(
			publish,
			"docker push uploads only blobs the registry lacks, so unchanged bucket layers are skipped",
		);
		assert.ok(!publish.includes("mode=max"));
		assert.ok(!publish.includes("--load"));
		assert.ok(!publish.includes("docker buildx create"));
		assert.ok(!publish.includes("--builder"));
	});
});
