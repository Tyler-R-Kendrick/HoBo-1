import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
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
import { releaseOciInputSparseCones } from "../release/release-oci-affected.mts";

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
		.map((line) => line.replace(/^ {4}/, "").trimEnd())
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
	const nextJob = rest.search(/^ {2}[a-z][a-z0-9-]+:/m);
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
	it("materializes the hosted toolchain and memory preflight before building MCP", () => {
		const workflow = readFileSync(
			join(root, ".github/workflows/release-hobo.yml"),
			"utf8",
		);
		const block = parseReleaseJobBlock(workflow, "release-oci-build-cli");
		expect(block).toContain("build-release-oci-image.mts hobo-mcp");
		expect(block).toContain("sparse-paths: ${{ env.RELEASE_SPARSE_PATHS }}");
		const cone = parseWorkflowEnvMultiline(workflow, "RELEASE_SPARSE_PATHS");
		const hosted = readFileSync(
			join(root, ".github/actions/ci-runner-preflight/hosted-toolchain.sh"),
			"utf8",
		);
		const pin = /^mise_version_file=(\S+)$/mu.exec(hosted)?.[1];
		if (!pin)
			throw new Error("hosted toolchain must name its mise version file");
		assertConeCoversPaths("MCP hosted toolchain", cone, [
			pin,
			"scripts/lib/mise-path.sh",
			"scripts/ci/memory-env.mts",
			"packages/internal/providers/ci/gh-actions/src/isolated-worker/job-memory-config.ts",
			".mise/locks",
		]);
		expect(existsSync(join(root, pin))).toBe(true);
	});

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
		expect(required).toEqual(expect.arrayContaining(["apps", "examples"]));
		expect(required).not.toContain("package.json");
		for (const cones of [
			hoboReleaseSparseCones(root),
			hoboReleasePagesSparseCones(),
			tsAutocodeReleaseSparseCones(),
		]) {
			expect(coneCoversPath(cones, "tools/pins/siblings.json")).toBe(true);
			expect(cones).not.toContain("tools/pins");
			expect(cones).not.toContain("media");
		}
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
			requiredPathsForTsAutocodeReleaseContract(root),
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
			"packages/internal/providers/ci/gh-actions/deploy/ci-runner/system-packages.txt",
			"packages/internal/providers/ci/gh-actions/deploy/ci-runner/base/Dockerfile",
			"scripts/lib/ci-runner-contract.mts",
			"packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh",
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

	it("release-hobo-cli fetches the ts-autocode pin before install", () => {
		const block = parseReleaseJobBlock(hoboWorkflow, "release-hobo-cli");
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

	it("nbgv gate decides release scope before preparing dotnet", () => {
		const block = parseReleaseJobBlock(hoboWorkflow, "release-main-train-gate");
		expect(block).toContain("$/.github/actions/ci-runner-preflight");
		expect(block).toContain("scripts/release/ensure-nbgv-toolchain.mts");
		expect(block).toMatch(/Prepare nbgv dotnet[\s\S]*timeout-minutes: 5/u);
		expect(block.indexOf("id: scope")).toBeLessThan(
			block.indexOf("Prepare nbgv dotnet"),
		);
		expect(block).toMatch(
			/Prepare nbgv dotnet[\s\S]*steps\.scope\.outputs\.run == 'true'[\s\S]*ensure-nbgv-toolchain\.mts/u,
		);
		expect(block).not.toMatch(/jdx\/mise-action@/u);
	});

	it("scheduled qualification installs the release dependencies before its tests", () => {
		const block = parseReleaseJobBlock(hoboWorkflow, "release-qualify");
		expect(block.indexOf("pnpm run pins:fetch ts-autocode")).toBeLessThan(
			block.indexOf(DEPS_LAYER_ACTION),
		);
		expect(block.indexOf(DEPS_LAYER_ACTION)).toBeLessThan(
			block.indexOf("pnpm run test:unit"),
		);
		const gate = parseReleaseJobBlock(hoboWorkflow, "release-main-train-gate");
		expect(gate).not.toContain(DEPS_LAYER_ACTION);
		expect(gate).not.toContain("pnpm run test:unit");
	});

	it("reuses the Fabric deps layer instead of always installing", () => {
		for (const job of ["release-qualify", "release-hobo-cli"]) {
			const block = parseReleaseJobBlock(hoboWorkflow, job);
			expect(block).toMatch(
				/- uses: \$\/\.github\/actions\/deps-layer\n(?: {8}if: [^\n]+\n(?: {10}[^\n]+\n)*)? {8}with:\n {10}mode: release\n/u,
			);
			expect(block).not.toContain(ROOT_PNPM_INSTALL);
			expect(block.includes('release-workspace: "@hobo/cli"')).toBe(
				job === "release-hobo-cli",
			);
		}
		const action = readFileSync(
			join(root, ".github/actions/deps-layer/action.yml"),
			"utf8",
		);
		expect(action).toContain(
			'pnpm --filter . --filter "${RELEASE_WORKSPACE}..." install --frozen-lockfile',
		);
	});

	it("builds independent images serially in live rehearsal and serializes cli and mcp", () => {
		const lane = readFileSync(
			join(root, "scripts/ci/lanes/release-oci-live.sh"),
			"utf8",
		);
		expect(lane).toContain(
			'if [ "$id" = "hobo-mcp" ] || [ "$id" = "hobo-cli" ]; then continue; fi',
		);
		expect(lane).toContain("build_one");
		expect(lane).not.toContain('build_one "$id" &');
		expect(lane).toContain("HOBO_TURBO_CONCURRENCY=1");
		expect(lane).toContain('if [[ " $IMAGE_IDS " == *" hobo-cli "* ]]; then');
		expect(lane).toContain('if [[ " $IMAGE_IDS " == *" hobo-mcp "* ]]; then');
	});
});

describe("release workflow shell lint diff base", () => {
	const lane = readFileSync(
		join(root, "scripts/ci/lanes/release-contract.sh"),
		"utf8",
	);

	it("release contract lint uses HEAD^1 for the tested merge revision", () => {
		expect(lane).toContain(
			'pnpm run lint:shell:changed -- --base="${PR_STACK_BASE:-HEAD^1}"',
		);
		expect(lane).not.toMatch(/lint:shell:changed[^\n]*--base=origin\/main/);
	});
});

describe("release workflow sparse-checkout sync", () => {
	const hoboWorkflow = readFileSync(
		join(root, ".github/workflows/release-hobo.yml"),
		"utf8",
	);
	const pagesWorkflow = readFileSync(
		join(root, ".github/workflows/cd-site.yml"),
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

	it("cd-site candidate sparse-paths matches canonical cone", () => {
		const inWorkflow = parseWorkflowEnvMultiline(
			pagesWorkflow,
			"RELEASE_PAGES_SPARSE_PATHS",
		);
		expect(sortedPaths(inWorkflow)).toEqual(
			sortedPaths(hoboReleasePagesSparseCones()),
		);
		const inJob = parseJobHoboCheckoutSparsePaths(pagesWorkflow, "candidate");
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
		const materializeEnv = parseWorkflowEnvMultiline(
			pagesWorkflow,
			"RELEASE_PAGES_MATERIALIZE_PATHS",
		);
		expect(materializeEnv).toEqual([...materialize]);
		const releasePages = pagesWorkflow.slice(
			pagesWorkflow.indexOf("\n  candidate:"),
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
