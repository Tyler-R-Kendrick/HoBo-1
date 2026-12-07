import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { releaseOciInputSparseCones } from "../release/release-oci-affected.mts";
import { depsContextPaths } from "../lib/deps-key.mts";
import {
	assertConeCoversPaths,
	coneCoversPath,
	filePathsRequiredByReleaseOciContractTests,
	formatSparseCheckoutBlock,
	hoboReleasePagesMaterializePaths,
	hoboReleasePagesSparseCones,
	hoboReleaseSparseCones,
	requiredPathsForHoboReleaseContract,
	requiredPathsForHoboReleasePages,
	requiredPathsForTsAutocodeReleaseContract,
	rootVitestSetupFiles,
	sparsePathLooksLikeNestedFile,
	splitSparseCheckoutPaths,
	tsAutocodeReleaseSparseCones,
} from "../lib/release-sparse-cone.mts";

const root = join(import.meta.dirname, "..", "..");

function parseWorkflowEnvMultiline(
	workflowText: string,
	envName: string,
): string[] {
	const re = new RegExp(`${envName}:\\s*\\|\\n((?:    .+\\n)+)`);
	const match = workflowText.match(re);
	if (!match?.[1]) {
		throw new Error(`workflow missing ${envName} multiline env block`);
	}
	return match[1]
		.split("\n")
		.map((line) => line.replace(/^    /, "").trimEnd())
		.filter((line) => line.length > 0);
}

/** Paths from a job's hobo-checkout `sparse-paths:` (inline block or env ref). */
function parseJobHoboCheckoutSparsePaths(
	workflowText: string,
	jobName: string,
): string[] {
	const jobStart = workflowText.indexOf(`${jobName}:`);
	if (jobStart < 0) {
		throw new Error(`workflow missing job ${jobName}`);
	}
	const jobBlock = workflowText.slice(jobStart);
	const checkoutMarker = "$/.github/actions/hobo-checkout";
	const checkoutIdx = jobBlock.indexOf(checkoutMarker);
	if (checkoutIdx < 0) {
		throw new Error(`${jobName} missing hobo-checkout step`);
	}
	const stepBlock = jobBlock.slice(checkoutIdx);
	const inlineMarker = "sparse-paths: |";
	const inlineStart = stepBlock.indexOf(inlineMarker);
	if (inlineStart >= 0) {
		return parseMultilineBlockAfterMarker(
			stepBlock.slice(inlineStart + inlineMarker.length),
			"            ",
		);
	}
	const envRef = stepBlock.match(
		/sparse-paths:\s*\$\{\{\s*env\.([A-Z0-9_]+)\s*\}\}/,
	);
	if (!envRef?.[1]) {
		throw new Error(`${jobName} hobo-checkout missing sparse-paths`);
	}
	return parseWorkflowEnvMultiline(workflowText, envRef[1]);
}

function parseMultilineBlockAfterMarker(
	afterMarker: string,
	linePrefix: string,
): string[] {
	const lines: string[] = [];
	for (const line of afterMarker.split("\n")) {
		if (!line.startsWith(linePrefix) && lines.length > 0) break;
		if (line.startsWith(linePrefix)) {
			const path = line.slice(linePrefix.length).trimEnd();
			if (path) lines.push(path);
		}
	}
	return lines;
}

function sortedPaths(paths: readonly string[]): string[] {
	return [...paths].sort();
}

function parseReleaseJobBlock(workflowText: string, jobId: string): string {
	const jobRe = new RegExp(`^  ${jobId}:`, "m");
	const match = jobRe.exec(workflowText);
	if (!match) {
		throw new Error(`workflow missing job ${jobId}`);
	}
	const start = match.index;
	const rest = workflowText.slice(start + 1);
	const nextJob = rest.search(/^  [a-z][a-z0-9-]+:/m);
	return nextJob === -1
		? workflowText.slice(start)
		: workflowText.slice(start, start + 1 + nextJob);
}

const ROOT_PNPM_INSTALL =
	"pnpm install --frozen-lockfile --config.confirmModulesPurge=false";
const DEPS_LAYER_ACTION = "uses: $/.github/actions/deps-layer";
const MATERIALIZE_RELEASE_VERSION =
	"node --no-warnings scripts/release/materialize-release-version.mts";

describe("release sparse cone requirements", () => {
	it("derives root vitest setup paths from vitest.config.ts", () => {
		const files = rootVitestSetupFiles(root);
		expect(files).toContain("test/setup/hobo-test-homes.ts");
		expect(files).toContain("test/setup/isolate-hobo-home.ts");
		for (const file of files) {
			expect(coneCoversPath(hoboReleaseSparseCones(root), file)).toBe(true);
		}
	});

	it("every release cone includes turbo's mise lock sidecars", () => {
		const sidecars = [
			".mise/locks/turbo/2.11.10/aube-lock.yaml",
			".mise/locks/turbo/2.11.10/package.json",
		];
		const cones = [
			hoboReleaseSparseCones(root),
			hoboReleasePagesSparseCones(),
			tsAutocodeReleaseSparseCones(),
		];
		for (const cone of cones) {
			for (const sidecar of sidecars) {
				expect(coneCoversPath(cone, sidecar), sidecar).toBe(true);
			}
		}
	});

	it("hobo release contract cone covers vitest setup and pins", () => {
		const cones = hoboReleaseSparseCones(root);
		assertConeCoversPaths(
			"hobo-release-contract",
			cones,
			requiredPathsForHoboReleaseContract(root),
		);
	});

	it("hobo release contract cone covers OCI input pathspec directories", () => {
		const required = releaseOciInputSparseCones();
		expect(required).toEqual(
			expect.arrayContaining(["apps", "examples", "media"]),
		);
		expect(required).not.toContain("package.json");
		assertConeCoversPaths(
			"hobo-release-oci-inputs",
			hoboReleaseSparseCones(root),
			required,
		);
	});

	it("hobo release contract cone covers OCI manifest dockerfiles", () => {
		const required = filePathsRequiredByReleaseOciContractTests(root);
		const dockerfiles = required.filter((p) =>
			p.startsWith("deploy/release/images/"),
		);
		expect(dockerfiles.length).toBeGreaterThan(1);
		const cones = hoboReleaseSparseCones(root);
		for (const path of dockerfiles) {
			expect(coneCoversPath(cones, path), path).toBe(true);
		}
	});

	it("hobo release pages cone covers pins fetch and deps checkout-key paths", () => {
		const cones = hoboReleasePagesSparseCones();
		expect(cones).not.toContain("src");
		assertConeCoversPaths(
			"hobo-release-pages",
			cones,
			requiredPathsForHoboReleasePages(root),
		);
		assertConeCoversPaths(
			"hobo-release-pages-deps",
			cones,
			depsContextPaths(root),
		);
	});

	it("ts-autocode release cone covers pins manifest", () => {
		assertConeCoversPaths(
			"ts-autocode-release-contract",
			tsAutocodeReleaseSparseCones(),
			requiredPathsForTsAutocodeReleaseContract(),
		);
	});
});

describe("release-ts-autocode workflow install order", () => {
	const tsWorkflow = readFileSync(
		join(root, ".github/workflows/release-ts-autocode.yml"),
		"utf8",
	);

	it("runs pins:fetch before root pnpm install", () => {
		const fetchIdx = tsWorkflow.indexOf("pnpm run pins:fetch ts-autocode");
		const installIdx = tsWorkflow.indexOf(
			"pnpm install --frozen-lockfile --config.confirmModulesPurge=false",
		);
		expect(fetchIdx).toBeGreaterThan(0);
		expect(installIdx).toBeGreaterThan(fetchIdx);
	});
});

describe("release-hobo publish jobs install order", () => {
	const hoboWorkflow = readFileSync(
		join(root, ".github/workflows/release-hobo.yml"),
		"utf8",
	);

	it("toolchain resolver checkout covers the script and every version input", () => {
		const paths = parseJobHoboCheckoutSparsePaths(
			hoboWorkflow,
			"release-toolchain-image",
		);
		for (const required of [
			"scripts/ci/ensure-ci-worker-image.mts",
			"scripts/lib/ci-runner-contract.mts",
			"mise.toml",
			"mise.lock",
			"packages/providers/ci/gh-actions/deploy/ci-runner/system-packages.txt",
			"packages/providers/ci/gh-actions/deploy/ci-runner/base/Dockerfile",
			"packages/providers/ci/gh-actions/deploy/ci-runner/base/install-playwright-headless-shell.sh",
			"packages/providers/ci/gh-actions/deploy/ci-runner/build.sh",
		]) {
			expect(coneCoversPath(paths, required), required).toBe(true);
		}
	});

	for (const jobId of ["release-publish", "release-npm"] as const) {
		it(`${jobId} runs materialize-release-version after pnpm install`, () => {
			const block = parseReleaseJobBlock(hoboWorkflow, jobId);
			const installIdx = block.indexOf(DEPS_LAYER_ACTION);
			const materializeIdx = block.indexOf(MATERIALIZE_RELEASE_VERSION);
			expect(installIdx).toBeGreaterThan(0);
			expect(materializeIdx).toBeGreaterThan(installIdx);
		});
	}

	it("release-hobo-integration fetches the ts-autocode pin before install", () => {
		const block = parseReleaseJobBlock(
			hoboWorkflow,
			"release-hobo-integration",
		);
		const fetchIdx = block.indexOf("pnpm run pins:fetch ts-autocode");
		const installIdx = block.indexOf(DEPS_LAYER_ACTION);
		expect(fetchIdx).toBeGreaterThan(0);
		expect(installIdx).toBeGreaterThan(fetchIdx);
	});

	it("release-oci-build-tag fetches the ts-autocode pin before ci-deps-recovery", () => {
		const block = parseReleaseJobBlock(hoboWorkflow, "release-oci-build-tag");
		const fetchIdx = block.indexOf("pnpm run pins:fetch ts-autocode");
		const recoveryIdx = block.indexOf(
			"uses: $/.github/actions/ci-deps-recovery",
		);
		expect(fetchIdx).toBeGreaterThan(0);
		expect(recoveryIdx).toBeGreaterThan(fetchIdx);
		expect(
			block.indexOf("scripts/release/build-release-oci-image.mts"),
		).toBeGreaterThan(recoveryIdx);
		expect(block).not.toContain("$/.github/actions/deps-layer");
		expect(block).not.toContain(ROOT_PNPM_INSTALL);
	});

	it("materialize-release-version avoids npm deps (gate-trust or tag-ref parse)", () => {
		const source = readFileSync(
			join(root, "scripts/release/materialize-release-version.mts"),
			"utf8",
		);
		const specifiers = [...source.matchAll(/from "([^"]+)"/gu)].map(
			(match) => match[1],
		);
		for (const specifier of specifiers) {
			expect(specifier ?? "", source).toMatch(
				/^node:|^\.\.\/lib\/release-version\.mts$/u,
			);
		}
		expect(source).toMatch(/shouldTrustGateReleaseVersion/u);
	});

	it("publish jobs keep nbgv mode but materialize trusts gate HOBO_RELEASE_VERSION", () => {
		for (const jobId of ["release-publish", "release-npm"] as const) {
			const block = parseReleaseJobBlock(hoboWorkflow, jobId);
			expect(block).toMatch(/HOBO_RELEASE_VERSION_MODE:.*nbgv/u);
			expect(block.indexOf(MATERIALIZE_RELEASE_VERSION)).toBeGreaterThan(
				block.indexOf(DEPS_LAYER_ACTION),
			);
		}
		const materialize = readFileSync(
			join(root, "scripts/release/materialize-release-version.mts"),
			"utf8",
		);
		expect(materialize).toMatch(/shouldTrustGateReleaseVersion/u);
	});

	it("compute-release-version imports npm deps and must run only after install", () => {
		const source = readFileSync(
			join(root, "scripts/release/compute-release-version.mts"),
			"utf8",
		);
		expect(source).toMatch(/from "\.\.\/lib\/nbgv-release-version\.mts"/u);
		const lib = readFileSync(
			join(root, "scripts/lib/nbgv-release-version.mts"),
			"utf8",
		);
		expect(lib).toMatch(/from "zod"/u);
		for (const jobId of ["release-publish", "release-npm"] as const) {
			const block = parseReleaseJobBlock(hoboWorkflow, jobId);
			expect(block.indexOf(MATERIALIZE_RELEASE_VERSION)).toBeGreaterThan(
				block.indexOf(DEPS_LAYER_ACTION),
			);
		}
	});
});

describe("release-hobo affected image job", () => {
	const hoboWorkflow = readFileSync(
		join(root, ".github/workflows/release-hobo.yml"),
		"utf8",
	);

	it("nbgv gate uses runner preflight instead of jdx/mise-action", () => {
		const jobMarker = "release-main-train-gate:";
		const jobStart = hoboWorkflow.indexOf(jobMarker);
		expect(jobStart).toBeGreaterThan(0);
		const nextJob = hoboWorkflow.indexOf("\n  release-contract:", jobStart + 1);
		const block = hoboWorkflow.slice(
			jobStart,
			nextJob === -1 ? undefined : nextJob,
		);
		expect(block).toContain("$/.github/actions/ci-runner-preflight");
		expect(block).toContain("scripts/release/ensure-nbgv-toolchain.mts");
		expect(block).toMatch(/Prepare nbgv dotnet[\s\S]*timeout-minutes: 5/u);
		expect(block).not.toMatch(/jdx\/mise-action@/u);
	});

	it("nbgv gate fetches ts-autocode before install in Resolve fixed alpha train version", () => {
		const stepMarker = "name: Resolve fixed alpha train version";
		const stepStart = hoboWorkflow.indexOf(stepMarker);
		expect(stepStart).toBeGreaterThan(0);
		const nextStep = hoboWorkflow.indexOf("\n      - name:", stepStart + 1);
		const stepBody = hoboWorkflow.slice(
			stepStart,
			nextStep === -1 ? undefined : nextStep,
		);
		const fetchIdx = stepBody.indexOf("pnpm run pins:fetch ts-autocode");
		const installIdx = stepBody.indexOf(
			"pnpm install --frozen-lockfile --config.confirmModulesPurge=false",
		);
		expect(fetchIdx).toBeGreaterThan(0);
		expect(installIdx).toBeGreaterThan(fetchIdx);
	});

	it("reuses the Fabric deps layer instead of always installing", () => {
		expect(hoboWorkflow).toMatch(
			/- uses: \$\/\.github\/actions\/deps-layer\n(?: {8}if: [^\n]+\n)? {8}with:\n {10}mode: release\n/u,
		);
		expect(hoboWorkflow).toContain("Link deps layer or install");
		expect(hoboWorkflow).toContain("deps-layer.mts check --require");
		expect(hoboWorkflow).not.toContain('if [ -n "${HOBO_CI_DEPS_LAYER:-}" ]');
		expect(hoboWorkflow).not.toMatch(
			/- run: pnpm install --frozen-lockfile --config\.confirmModulesPurge=false/u,
		);
		expect(hoboWorkflow).toContain(
			"reusing the runner's deps layer; skip pnpm install",
		);
		expect(hoboWorkflow).toContain(
			"pnpm install --frozen-lockfile --config.confirmModulesPurge=false",
		);
	});

	it("builds independent images serially on PR contract and serializes cli and mcp", () => {
		expect(hoboWorkflow).toContain(
			'if [ "$id" = "hobo-mcp" ] || [ "$id" = "hobo-cli" ]; then continue; fi',
		);
		expect(hoboWorkflow).toContain("build_one");
		expect(hoboWorkflow).not.toContain('build_one "$id" &');
		expect(hoboWorkflow).toContain('HOBO_TURBO_CONCURRENCY: "1"');
		expect(hoboWorkflow).toContain(
			'if [[ " $IMAGE_IDS " == *" hobo-cli "* ]]; then',
		);
		expect(hoboWorkflow).toContain(
			'if [[ " $IMAGE_IDS " == *" hobo-mcp "* ]]; then',
		);
	});
});

describe("release workflow shell lint diff base", () => {
	const hoboWorkflow = readFileSync(
		join(root, ".github/workflows/release-hobo.yml"),
		"utf8",
	);

	for (const [label, workflow] of [["release-hobo", hoboWorkflow]] as const) {
		it(`${label} lint:shell:changed uses HEAD^1 (sparse checkout has no origin/main)`, () => {
			expect(workflow).toContain(
				"pnpm run lint:shell:changed -- --base=HEAD^1",
			);
			expect(workflow).not.toMatch(
				/lint:shell:changed[^\n]*--base=origin\/main/,
			);
		});
	}
});

describe("release workflow sparse-checkout sync", () => {
	const hoboWorkflow = readFileSync(
		join(root, ".github/workflows/release-hobo.yml"),
		"utf8",
	);
	const tsWorkflow = readFileSync(
		join(root, ".github/workflows/release-ts-autocode.yml"),
		"utf8",
	);

	it("release-hobo RELEASE_SPARSE_PATHS matches canonical cone", () => {
		const inWorkflow = parseWorkflowEnvMultiline(
			hoboWorkflow,
			"RELEASE_SPARSE_PATHS",
		);
		expect(sortedPaths(inWorkflow)).toEqual(
			sortedPaths(hoboReleaseSparseCones(root)),
		);
	});

	it("release-hobo pages job sparse-paths matches canonical cone", () => {
		const inWorkflow = parseWorkflowEnvMultiline(
			hoboWorkflow,
			"RELEASE_PAGES_SPARSE_PATHS",
		);
		expect(sortedPaths(inWorkflow)).toEqual(
			sortedPaths(hoboReleasePagesSparseCones()),
		);
		const inJob = parseJobHoboCheckoutSparsePaths(
			hoboWorkflow,
			"release-pages",
		);
		expect(sortedPaths(inJob)).toEqual(sortedPaths(inWorkflow));
	});

	it("release-ts-autocode sparse-checkout matches canonical cone", () => {
		const inWorkflow = parseJobHoboCheckoutSparsePaths(
			tsWorkflow,
			"ts-autocode-release-contract",
		);
		expect(sortedPaths(inWorkflow)).toEqual(
			sortedPaths(tsAutocodeReleaseSparseCones()),
		);
	});

	it("formatSparseCheckoutBlock is stable newline-separated paths", () => {
		const block = formatSparseCheckoutBlock(["scripts", "test/setup"]);
		expect(block).toBe("scripts\ntest/setup\n");
	});

	it("splitSparseCheckoutPaths separates root files from directory cones", () => {
		const split = splitSparseCheckoutPaths([
			"scripts",
			"mise.toml",
			"packages",
			"package.json",
		]);
		expect([...split.directoryCones].sort()).toEqual(["packages", "scripts"]);
		expect([...split.rootFiles].sort()).toEqual(["mise.toml", "package.json"]);
	});

	it("never classifies examples/browser-runtime/wit/station.wit as a directory cone", () => {
		const wit = "examples/browser-runtime/wit/station.wit";
		expect(sparsePathLooksLikeNestedFile(wit)).toBe(true);
		const split = splitSparseCheckoutPaths(hoboReleasePagesSparseCones());
		expect(split.directoryCones).not.toContain(wit);
		const withRedundantWit = splitSparseCheckoutPaths([
			...hoboReleasePagesSparseCones(),
			wit,
		]);
		expect(withRedundantWit.directoryCones).not.toContain(wit);
		expect(withRedundantWit.rootFiles).toContain(wit);
		expect(coneCoversPath(withRedundantWit.directoryCones, wit)).toBe(true);
	});

	it("pages sparse cone covers browser-runtime wit via examples directory cone", () => {
		const wit = "examples/browser-runtime/wit/station.wit";
		const cones = hoboReleasePagesSparseCones();
		expect(cones).not.toContain(wit);
		expect(coneCoversPath(cones, wit)).toBe(true);
		assertConeCoversPaths(
			"release-pages",
			cones,
			requiredPathsForHoboReleasePages(root),
		);
	});

	it("release-pages materializes wit after examples cone (run 45531803775)", () => {
		const split = splitSparseCheckoutPaths(hoboReleasePagesSparseCones());
		expect(split.directoryCones).toContain("examples");
		const materialize = hoboReleasePagesMaterializePaths();
		expect(materialize).toEqual(["examples/browser-runtime/wit"]);
		expect(
			coneCoversPath(split.directoryCones, "examples/browser-runtime/wit"),
		).toBe(true);
		const hoboWorkflow = readFileSync(
			join(root, ".github/workflows/release-hobo.yml"),
			"utf8",
		);
		const materializeEnv = parseWorkflowEnvMultiline(
			hoboWorkflow,
			"RELEASE_PAGES_MATERIALIZE_PATHS",
		);
		expect(materializeEnv).toEqual([...materialize]);
		const releasePages = hoboWorkflow.slice(
			hoboWorkflow.indexOf("\n  release-pages:"),
		);
		expect(releasePages).toMatch(
			/materialize-paths: \$\{\{ env\.RELEASE_PAGES_MATERIALIZE_PATHS \}\}/,
		);
		expect(
			existsSync(join(root, "examples/browser-runtime/wit/station.wit")),
		).toBe(true);
	});

	it("hobo-checkout materialize step fails closed when wit tree stays absent", () => {
		const action = readFileSync(
			join(root, ".github/actions/hobo-checkout/action.yml"),
			"utf8",
		);
		expect(action).toMatch(/Materialize required sparse paths/);
		expect(action).toMatch(/materialize-paths:/);
		const block = action.slice(
			action.indexOf("Materialize required sparse paths"),
		);
		expect(block).toMatch(/sparse checkout did not materialize required path/);
		expect(block).toMatch(/sparse checkout missing or empty/);
		expect(block).toMatch(/does not match HEAD/);
		expect(block).toMatch(/ls -la "\$path"/);
		expect(block).not.toMatch(/if \[ -e "\$target" \]; then[\s\S]*return 0/);
		expect(block).toMatch(
			/git sparse-checkout add --skip-checks -- "\$target"/,
		);
		expect(block).toMatch(/git checkout HEAD -- "\$target"/);
		expect(block).toMatch(/git hash-object "\$wit_file"/);
	});

	it("materialize always refreshes paths even when left on disk (run 45539357482)", () => {
		const action = readFileSync(
			join(root, ".github/actions/hobo-checkout/action.yml"),
			"utf8",
		);
		const block = action.slice(
			action.indexOf("Materialize required sparse paths"),
			action.indexOf("Initialize submodules"),
		);
		expect(block).toMatch(/materialize_path/);
		const fn = block.slice(block.indexOf("materialize_path()"));
		expect(fn).not.toMatch(/if \[ -e "\$target" \]/);
		expect(fn).toMatch(/git checkout HEAD -- "\$target"/);
		expect(block).toMatch(/assert_wit_station_file/);
	});

	it("hobo-checkout rejects nested file paths in cone initialization", () => {
		const action = readFileSync(
			join(root, ".github/actions/hobo-checkout/action.yml"),
			"utf8",
		);
		expect(action).toMatch(/looks_like_nested_file/);
		const split = action.indexOf("Split sparse directory cones and root files");
		expect(split).toBeGreaterThan(-1);
		const splitBlock = action.slice(split, split + 2_500);
		expect(splitBlock).toMatch(
			/is_root_file "\$path" \|\| looks_like_nested_file "\$path"/,
		);
		expect(splitBlock).not.toMatch(
			/examples\/browser-runtime\/wit\/station\.wit/,
		);
	});

	it("hobo-checkout checks out sparse root files after cone clone", () => {
		const action = readFileSync(
			join(root, ".github/actions/hobo-checkout/action.yml"),
			"utf8",
		);
		expect(action).toMatch(/Checkout sparse root files \(non-cone\)/);
		expect(action).toMatch(
			/ROOT_FILES: \$\{\{ steps\.sparse\.outputs\.root_files \}\}/,
		);
		expect(action).not.toMatch(
			/git checkout HEAD -- \$\{\{ steps\.sparse\.outputs\.root_files \}\}/,
		);
		expect(action).toMatch(/git checkout HEAD -- "\$\{root\[@\]\}"/);
		expect(action).toMatch(/git sparse-checkout add --skip-checks -- "\$path"/);
		expect(action).not.toMatch(/git checkout HEAD -- "\$\{paths\[@\]\}"/);
	});
});
