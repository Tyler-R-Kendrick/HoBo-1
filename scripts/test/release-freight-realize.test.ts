/**
 * HoBo releases realize through @hobo/cd, offline: the built `hobo` CD
 * composition with release/hobo-release.delivery.ts as its topology (what
 * `--yard` loads), recorded registry and GitHub fixtures behind the
 * HttpTransport, and a CD clock that advances per call so verification
 * windows elapse without waiting. The fixtures are the provider packages' own
 * offline worlds (the distribution-spec registry and the GitHub REST world the
 * resolvers' contract tests run against).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { slow } from "../../apps/cli/test/support/slow.js";
import { camps } from "../../deploy/release/train.delivery.ts";
import { ReleaseFreightBlockedError } from "../../packages/internal/providers/cd/release/src/release-freight-detail.ts";
import {
	HOBO_CLI_DIST,
	openReleaseCd,
	promoteReleaseFreight,
	promoteReleaseStable,
	promoteReleaseStableHomes,
	qualifyReleaseCandidate,
	RELEASE_DELIVERY_MODULE,
	type ReleaseCdSeams,
	type ReleaseCredentials,
	recordReleaseFreight,
	releaseCampId,
	releaseCampRealizeScope,
	releaseDriveFor,
	releaseReportPath,
	releaseSource,
	releaseWorkflowCredentials,
	releaseWorkflowGithubAppScopeAllowed,
} from "../release/create-github-release.mts";
import {
	promoteSiteStable,
	qualifySiteCandidate,
	qualifySiteRelease,
} from "../release/deploy-site.mts";

const ROOT = join(import.meta.dirname, "..", "..");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const GHCR_TOKEN = "ghs_releaseFixtureToken0123456789";
const VERSION = "0.0.0-alpha.7";
const REPOSITORY = "hobo-labs/hobo/hobo-sdk";

// The recorded GitHub world (provider-github test support) serves this site.
const OWNER = "hobo-fixtures";
const REPO = "site";
// The Pages Camp follows the repository the workflow runs in. Set before the
// release topology module first loads.
process.env.GITHUB_REPOSITORY = `${OWNER}/${REPO}`;

const built = existsSync(HOBO_CLI_DIST);
// The release-contract lane builds @hobo/hobo first and sets this: there a
// missing build fails the lane instead of skipping the proof.
if (!built && process.env.HOBO_RELEASE_REALIZE_REQUIRED === "1")
	throw new Error(
		`release-freight-realize: ${HOBO_CLI_DIST} is missing; build @hobo/cli first`,
	);

// The providers' offline worlds load only when the built packages they import
// exist (the suite skips visibly otherwise).
type Fixtures = Readonly<{
	FakeRegistryWorld: typeof import("../../packages/internal/providers/cloud/oci-registry/test/support/fake-registry.ts").FakeRegistryWorld;
	image: typeof import("../../packages/internal/providers/cloud/oci-registry/test/support/fixtures.ts").image;
	declareLatin1Transport: typeof import("../../packages/internal/providers/cloud/oci-registry/src/byte-transport.ts").declareLatin1Transport;
	githubWorld: typeof import("../../packages/internal/providers/cloud/github/test/support/world.ts").githubWorld;
	TOKEN: string;
	npm: typeof import("../../packages/internal/providers/cloud/npm/test/support/world.ts");
	signer: typeof import("../../packages/internal/providers/cd/npm-signer/src/index.ts");
	sigstore: typeof import("../../packages/internal/cd/core/test/provenance/sigstore-fixture.ts");
}>;
let fx: Fixtures;
// The core transport types, as the providers' worlds use them.
type HttpTransport = InstanceType<Fixtures["FakeRegistryWorld"]>["transport"];
type TransportRequest = Parameters<HttpTransport>[0];
if (!built)
	console.warn(
		`release-freight-realize: skipping (no ${HOBO_CLI_DIST}; build @hobo/cli first)`,
	);

/** A CD clock that advances on every read: verification windows elapse at once. */
function clock(stepMs = 500): () => number {
	let at = Date.parse("2026-11-12T00:00:00Z");
	return () => (at += stepMs);
}

function ghcrWorld() {
	return new fx.FakeRegistryWorld("latin1", [
		{
			host: "ghcr.io",
			auth: {
				kind: "bearer",
				realm: "https://ghcr.io/token",
				service: "ghcr.io",
				username: "hobo-release",
				password: GHCR_TOKEN,
				anonymousPull: true,
			},
		},
	]);
}

/** Probes the release pipelines declare, answered as the live targets do. */
function withProbes(
	inner: HttpTransport,
	seen: TransportRequest[],
	pages?: ReturnType<Fixtures["githubWorld"]>,
): HttpTransport {
	return async (request) => {
		seen.push(request);
		if (request.url === "https://ghcr.io/v2/")
			return { status: 401, headers: {}, body: "" };
		if (request.url === "https://registry.npmjs.org/-/ping")
			return { status: 200, headers: {}, body: "{}" };
		if (
			pages &&
			request.headers["user-agent"] === "hobo-cd-probe" &&
			request.url ===
				`https://api.github.com/repos/${OWNER}/${REPO}/pages/builds/latest`
		) {
			const build = pages.builds.at(-1);
			return build?.status === "built" &&
				build.commit === pages.refs.get("gh-pages")
				? { status: 200, headers: {}, body: JSON.stringify(build) }
				: { status: 404, headers: {}, body: "" };
		}
		return inner(request);
	};
}

function githubAppInstallationToken(token: string): ReleaseCredentials {
	return {
		async resolve(ref) {
			if (ref !== `github-app://${OWNER}/${REPO}`)
				throw new Error(`no installation for ${ref}`);
			return { token };
		},
	};
}

function seams(
	http: HttpTransport,
	passes = 40,
	token = GHCR_TOKEN,
): ReleaseCdSeams {
	return {
		http,
		now: clock(),
		drive: { passes, intervalMs: 0 },
		credentials: githubAppInstallationToken(token),
	};
}

const env = {
	HOBO_RELEASE_REVISION: COMMIT,
	GITHUB_REPOSITORY: `${OWNER}/${REPO}`,
	GITHUB_RUN_ID: "42",
};

function npmOidcToken(token: string): ReleaseCredentials {
	return {
		async resolve(ref) {
			if (ref !== "github-actions://npm-oidc")
				throw new Error(`no entry for ${ref}`);
			return { token };
		},
	};
}

/** Every byte the release journal and artifact store hold, as text. */
function journalText(home: string): string {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else out.push(readFileSync(path).toString("latin1"));
		}
	};
	walk(home);
	return out.join("\n");
}

describe.skipIf(!built)(
	"HoBo releases realize through @hobo/cd-core (offline)",
	{ timeout: slow(120_000) },
	() => {
		beforeAll(async () => {
			const registry = await import(
				"../../packages/internal/providers/cloud/oci-registry/test/support/fake-registry.ts"
			);
			const images = await import(
				"../../packages/internal/providers/cloud/oci-registry/test/support/fixtures.ts"
			);
			const github = await import(
				"../../packages/internal/providers/cloud/github/test/support/world.ts"
			);
			const bytes = await import(
				"../../packages/internal/providers/cloud/oci-registry/src/byte-transport.ts"
			);
			expect([github.OWNER, github.REPO]).toEqual([OWNER, REPO]);
			fx = {
				FakeRegistryWorld: registry.FakeRegistryWorld,
				image: images.image,
				declareLatin1Transport: bytes.declareLatin1Transport,
				githubWorld: github.githubWorld,
				TOKEN: github.TOKEN,
				npm: await import(
					"../../packages/internal/providers/cloud/npm/test/support/world.ts"
				),
				signer: await import(
					"../../packages/internal/providers/cd/npm-signer/src/index.ts"
				),
				sigstore: await import(
					"../../packages/internal/cd/core/test/provenance/sigstore-fixture.ts"
				),
			};
		});

		it("loads the release topology through the built binary with --yard", () => {
			const home = mkdtempSync(join(tmpdir(), "hobo-release-yard-"));
			const run = spawnSync(
				process.execPath,
				[
					"--no-warnings",
					join(ROOT, "apps", "cli", "dist", "bin", "hobo.js"),
					"deploy",
					"camp",
					"list",
					"--yard",
					RELEASE_DELIVERY_MODULE,
					"--json",
				],
				{
					cwd: ROOT,
					encoding: "utf8",
					env: { ...process.env, HOBO_HOME: home },
				},
			);
			expect(run.status, run.stderr).toBe(0);
			const ids = [...run.stdout.matchAll(/hobo-release\/[a-z]+-[a-z]+/gu)].map(
				(m) => m[0],
			);
			for (const family of ["npm", "oci", "pages"] as const)
				for (const channel of ["candidate", "stable"] as const)
					expect(ids).toContain(releaseCampId(family, channel));
			const applied = spawnSync(
				process.execPath,
				[
					"--no-warnings",
					join(ROOT, "apps", "cli", "dist", "bin", "hobo.js"),
					"deploy",
					"pipeline",
					"apply",
					"--file",
					RELEASE_DELIVERY_MODULE,
					"--json",
				],
				{
					cwd: ROOT,
					encoding: "utf8",
					env: { ...process.env, HOBO_HOME: home },
				},
			);
			expect(applied.status, applied.stderr).toBe(0);
			expect(JSON.parse(applied.stdout).code).toBe("HOBO_CD_PIPELINE_APPLIED");
		});

		it("OCI: candidate realizes the release tag on the recorded digest, stable re-observes it", async () => {
			const world = ghcrWorld();
			const fixture = fx.image({ platform: "amd64", binary: true });
			for (const blob of fixture.blobs)
				world.seedBlob("ghcr.io", REPOSITORY, blob.bytes);
			// What docker push left: the manifest by digest, no release tag yet.
			world.seedManifest(
				"ghcr.io",
				REPOSITORY,
				fixture.text,
				fixture.mediaType,
			);
			const seen: TransportRequest[] = [];
			// Stable runs in jobs whose GITHUB_TOKEN holds no `packages: write`:
			// from then on the token endpoint refuses any push scope outright.
			let pullOnly = false;
			const denied: string[] = [];
			const ghcr: HttpTransport = async (request) => {
				const url = new URL(request.url);
				if (
					pullOnly &&
					url.host === "ghcr.io" &&
					url.pathname === "/token" &&
					url.searchParams.getAll("scope").some((s) => /push/u.test(s))
				) {
					denied.push(request.url);
					return {
						status: 403,
						headers: {},
						body: JSON.stringify({ errors: [{ code: "DENIED" }] }),
					};
				}
				return world.transport(request);
			};
			const fixtures = seams(withProbes(ghcr, seen));
			const home = mkdtempSync(join(tmpdir(), "hobo-release-oci-"));
			const { verdict } = await qualifyReleaseCandidate({
				home,
				family: "oci",
				env,
				seams: fixtures,
				registry: [
					{
						name: "hobo-sdk",
						kind: "ARTIFACT_KIND_OCI_IMAGE",
						digest: fixture.digest,
						coordinate: `ghcr.io/${REPOSITORY}@${fixture.digest}`,
						ecosystem: "oci",
						mediaType: "",
					},
				],
				labels: { "hobo.cd/oci.tags": VERSION },
			});
			expect(verdict.outcome).toBe("qualified");
			// The realizer wrote exactly the release tag, by digest: no blob, no
			// manifest upload (the content is already there), no other tag.
			expect(world.paths("PUT")).toEqual([
				`PUT ghcr.io/v2/${REPOSITORY}/manifests/${VERSION}`,
			]);
			expect(world.repo("ghcr.io", REPOSITORY).tags.get(VERSION)).toBe(
				fixture.digest,
			);
			pullOnly = true;
			expect(await promoteReleaseStable(home, env, fixtures)).toBe(true);
			const report = JSON.parse(
				readFileSync(releaseReportPath(home, "oci"), "utf8"),
			);
			expect(report.channels.stable.outcome).toBe("qualified");
			// Stable observed (resolver read, pull scope): it never asked for push.
			expect(denied).toEqual([]);
			// Stable re-observed; it wrote nothing more.
			expect(world.paths("PUT")).toHaveLength(1);
			// The token reached only the registry's token endpoint, never a record.
			expect(journalText(home)).not.toContain(GHCR_TOKEN);
			expect(seen.some((r) => r.url === "https://ghcr.io/v2/")).toBe(true);
		});

		it("OCI: stable verifies distinct release journals concurrently and blocks on any missing evidence", async () => {
			const world = ghcrWorld();
			const fixture = fx.image({ platform: "amd64", binary: true });
			const repositories = [REPOSITORY, "hobo-labs/hobo/hobo-cli"];
			const releaseSeams = seams(withProbes(world.transport, []));
			const homes = [];
			for (const repository of repositories) {
				for (const blob of fixture.blobs)
					world.seedBlob("ghcr.io", repository, blob.bytes);
				world.seedManifest(
					"ghcr.io",
					repository,
					fixture.text,
					fixture.mediaType,
				);
				const home = mkdtempSync(join(tmpdir(), "hobo-stable-journal-"));
				homes.push(home);
				await qualifyReleaseCandidate({
					home,
					family: "oci",
					env,
					seams: releaseSeams,
					registry: [
						{
							name: repository.split("/").at(-1) ?? "",
							kind: "ARTIFACT_KIND_OCI_IMAGE",
							digest: fixture.digest,
							coordinate: `ghcr.io/${repository}@${fixture.digest}`,
							ecosystem: "oci",
							mediaType: fixture.mediaType,
						},
					],
					labels: { "hobo.cd/oci.tags": VERSION },
				});
			}
			const reached = new Set<string>();
			let signalAllRepositories: (() => void) | undefined;
			const allRepositories = new Promise<void>((resolve) => {
				signalAllRepositories = resolve;
			});
			const overlapped = new Set<string>();
			const stable: HttpTransport = async (request) => {
				const path = new URL(request.url).pathname;
				const repository = repositories.find((repo) =>
					path.startsWith(`/v2/${repo}/`),
				);
				if (repository && !reached.has(repository)) {
					reached.add(repository);
					if (reached.size === repositories.length) signalAllRepositories?.();
					const timer = new AbortController();
					try {
						const bothRunning = await Promise.race([
							allRepositories.then(() => true),
							delay(3000, false, { signal: timer.signal }),
						]);
						if (bothRunning) overlapped.add(repository);
					} finally {
						timer.abort();
					}
				}
				return world.transport(request);
			};
			const before = world.paths("PUT");
			const missing = mkdtempSync(join(tmpdir(), "hobo-stable-missing-"));
			expect(
				await promoteReleaseStableHomes([...homes, missing], env, {
					...releaseSeams,
					http: withProbes(stable, []),
				}),
			).toBe(false);
			expect(overlapped).toEqual(new Set(repositories));
			for (const home of homes) {
				const report = JSON.parse(
					readFileSync(releaseReportPath(home, "oci"), "utf8"),
				);
				expect(report.channels.stable.outcome).toBe("qualified");
			}
			expect(await promoteReleaseStableHomes(homes, env, releaseSeams)).toBe(
				true,
			);
			expect(world.paths("PUT")).toEqual(before);
		});

		it("OCI: candidate pushes a built image from the artifact store (config and layers, manifest by digest, tag), stable re-observes", async () => {
			// Nothing in this proof may reach a real network.
			const fetched = vi.fn(async () => {
				throw new Error("the release reached the network");
			});
			vi.stubGlobal("fetch", fetched);
			const world = ghcrWorld();
			const fixture = fx.image({ platform: "amd64", binary: true });
			const [config, layer] = fixture.blobs;
			if (!config || !layer) throw new Error("fixture has no config/layer");
			// The toolchain image's repository already holds the config blob.
			world.seedBlob("ghcr.io", "hobo-labs/hobo/hobo-ci-worker", config.bytes);
			const seen: TransportRequest[] = [];
			const fixtures = seams(
				fx.declareLatin1Transport(withProbes(world.transport, seen)),
			);
			const home = mkdtempSync(join(tmpdir(), "hobo-release-oci-push-"));
			const manifest = new TextEncoder().encode(fixture.text);
			const { verdict } = await qualifyReleaseCandidate({
				home,
				family: "oci",
				env,
				seams: fixtures,
				registry: [
					{
						name: "hobo-sdk",
						kind: "ARTIFACT_KIND_OCI_IMAGE",
						digest: fixture.digest,
						coordinate: `ghcr.io/${REPOSITORY}@${fixture.digest}`,
						ecosystem: "store",
						mediaType: fixture.mediaType,
						sizeBytes: String(manifest.byteLength),
					},
				],
				blobs: [manifest, config.bytes, layer.bytes],
				labels: {
					"hobo.cd/oci.tags": VERSION,
					"hobo.cd/oci.mount-from": "hobo-labs/hobo/hobo-ci-worker",
				},
			});
			expect(verdict.outcome).toBe("qualified");
			const repo = world.repo("ghcr.io", REPOSITORY);
			// The registry computed the digest from the bytes it received: the
			// digest recorded as Freight is the digest GHCR serves.
			expect(repo.manifests.has(fixture.digest)).toBe(true);
			expect(repo.tags.get(VERSION)).toBe(fixture.digest);
			expect(
				Buffer.from(world.hosts.get("ghcr.io")?.blobs.get(layer.digest) ?? []),
			).toEqual(Buffer.from(layer.bytes));
			// Config mounted across repositories, the binary layer uploaded, then
			// the manifest by digest and the release tag.
			const mounts = world.calls.filter(
				(call) => call.method === "POST" && call.url.includes("mount="),
			);
			expect(
				mounts.map((call) => new URL(call.url).searchParams.get("mount")),
			).toContain(config.digest);
			const puts = world.paths("PUT");
			expect(
				puts.filter((path) => path.includes("/blobs/uploads/")),
			).toHaveLength(1);
			expect(puts.filter((path) => path.includes("/manifests/"))).toEqual([
				`PUT ghcr.io/v2/${REPOSITORY}/manifests/${fixture.digest}`,
				`PUT ghcr.io/v2/${REPOSITORY}/manifests/${VERSION}`,
			]);
			expect(fetched).not.toHaveBeenCalled();
			expect(await promoteReleaseStable(home, env, fixtures)).toBe(true);
			expect(world.paths("PUT")).toHaveLength(3);
			expect(journalText(home)).not.toContain(GHCR_TOKEN);
		});

		it("OCI: stable only observes: a drifted target blocks it, and it never asks for push scope", async () => {
			const world = ghcrWorld();
			const fixture = fx.image({ platform: "amd64", binary: false });
			for (const blob of fixture.blobs)
				world.seedBlob("ghcr.io", REPOSITORY, blob.bytes);
			world.seedManifest(
				"ghcr.io",
				REPOSITORY,
				fixture.text,
				fixture.mediaType,
			);
			// GHCR answers a push-scoped token request from a token without
			// `packages: write` (the stable jobs') with 403, not a downgrade.
			let pullOnly = false;
			const pushAsked: string[] = [];
			const ghcr: HttpTransport = async (request) => {
				const url = new URL(request.url);
				if (
					pullOnly &&
					url.pathname === "/token" &&
					url.searchParams.getAll("scope").some((s) => /push/u.test(s))
				) {
					pushAsked.push(request.url);
					return { status: 403, headers: {}, body: "" };
				}
				return world.transport(request);
			};
			const fixtures = seams(withProbes(ghcr, []));
			const home = mkdtempSync(join(tmpdir(), "hobo-release-oci-"));
			const { verdict } = await qualifyReleaseCandidate({
				home,
				family: "oci",
				env,
				seams: fixtures,
				registry: [
					{
						name: "hobo-sdk",
						kind: "ARTIFACT_KIND_OCI_IMAGE",
						digest: fixture.digest,
						coordinate: `ghcr.io/${REPOSITORY}@${fixture.digest}`,
						ecosystem: "oci",
						mediaType: "",
					},
				],
				labels: { "hobo.cd/oci.tags": VERSION },
			});
			expect(verdict.outcome).toBe("qualified");
			const writes = world.paths("PUT").length;
			// Someone deleted the release tag between candidate and stable.
			world.repo("ghcr.io", REPOSITORY).tags.delete(VERSION);
			pullOnly = true;
			expect(
				await promoteReleaseStable(home, env, {
					...fixtures,
					drive: { passes: 6, intervalMs: 0 },
				}),
			).toBe(false);
			// Stable re-read the target and found it drifted: it did not repair
			// it (that is candidate's write), and never asked for push scope.
			expect(pushAsked).toEqual([]);
			expect(world.paths("PUT")).toHaveLength(writes);
		});

		it("OCI: a digest the registry does not hold blocks the release (no fallback)", async () => {
			const world = ghcrWorld();
			const fixture = fx.image({ platform: "arm64", binary: false });
			const home = mkdtempSync(join(tmpdir(), "hobo-release-oci-"));
			const cd = await openReleaseCd({
				home,
				env,
				seams: seams(withProbes(world.transport, [])),
			});
			try {
				await expect(
					recordReleaseFreight(cd, {
						family: "oci",
						source: releaseSource(env),
						registry: [
							{
								name: "hobo-sdk",
								kind: "ARTIFACT_KIND_OCI_IMAGE",
								digest: fixture.digest,
								coordinate: `ghcr.io/${REPOSITORY}@${fixture.digest}`,
								ecosystem: "oci",
								mediaType: "",
							},
						],
					}),
				).rejects.toThrow(/freight record refused/);
			} finally {
				await cd.close();
			}
			expect(world.mutations()).toBe(0);
		});

		it("stable refuses Freight that never qualified at candidate (lineage)", async () => {
			const world = ghcrWorld();
			const fixture = fx.image({ platform: "amd64", binary: false });
			for (const blob of fixture.blobs)
				world.seedBlob("ghcr.io", REPOSITORY, blob.bytes);
			world.seedManifest(
				"ghcr.io",
				REPOSITORY,
				fixture.text,
				fixture.mediaType,
			);
			const home = mkdtempSync(join(tmpdir(), "hobo-release-oci-"));
			const cd = await openReleaseCd({
				home,
				env,
				seams: seams(withProbes(world.transport, [])),
			});
			try {
				const { freightId } = await recordReleaseFreight(cd, {
					family: "oci",
					source: releaseSource(env),
					registry: [
						{
							name: "hobo-sdk",
							kind: "ARTIFACT_KIND_OCI_IMAGE",
							digest: fixture.digest,
							coordinate: `ghcr.io/${REPOSITORY}@${fixture.digest}`,
							ecosystem: "oci",
							mediaType: "",
						},
					],
					labels: { "hobo.cd/oci.tags": VERSION },
				});
				const verdict = await promoteReleaseFreight(cd, {
					family: "oci",
					channel: "stable",
					freightId,
					drive: { passes: 5, intervalMs: 0 },
				});
				expect(verdict.outcome).toBe("blocked");
			} finally {
				await cd.close();
			}
			expect(world.paths("PUT")).toEqual([]);
		});

		it("Pages promotion drives logical cd-realize scopes through workflow credentials", async () => {
			const resolvedScopes: string[] = [];
			const pagesCamp = camps.find(
				(camp) => camp.logicalId === "hobo-release/pages-candidate",
			);
			expect(pagesCamp).toBeDefined();
			if (!pagesCamp) throw new Error("release catalog lacks the Pages camp");
			const workflow = releaseWorkflowCredentials({
				GITHUB_REPOSITORY: `${OWNER}/${REPO}`,
				GITHUB_TOKEN: fx.TOKEN,
			});
			const credentials: ReleaseCredentials = {
				async resolve(ref, scope) {
					resolvedScopes.push(scope);
					if (!releaseWorkflowGithubAppScopeAllowed(scope))
						throw new ReleaseFreightBlockedError(
							"scope-not-allowed",
							ref,
							scope,
						);
					return workflow.resolve(ref, scope);
				},
			};
			const world = fx.githubWorld({ sourceBranch: "gh-pages" });
			const github: HttpTransport = async (request) => {
				const response = await world.transport(request);
				if (request.method !== "GET") world.finishBuild("built");
				return response;
			};
			const dist = mkdtempSync(join(tmpdir(), "hobo-site-dist-scope-"));
			writeFileSync(join(dist, "index.html"), "<h1>HoBo</h1>\n");
			writeFileSync(join(dist, ".nojekyll"), "");
			const home = mkdtempSync(join(tmpdir(), "hobo-release-pages-scope-"));
			await qualifySiteRelease({
				dist,
				home,
				env,
				seams: {
					...seams(withProbes(github, []), 700, fx.TOKEN),
					credentials,
				},
			});
			expect(resolvedScopes.length).toBeGreaterThan(0);
			expect(resolvedScopes).toContain(releaseCampRealizeScope(pagesCamp));
			expect(
				resolvedScopes.some(
					(scope) => scope === `cd-realize:${pagesCamp.campId}`,
				),
			).toBe(false);
		});

		it("Pages: candidate publishes the tree to gh-pages as `deploy: <sha>`, stable re-observes it", async () => {
			const world = fx.githubWorld({ sourceBranch: "gh-pages" });
			const github: HttpTransport = async (request) => {
				const response = await world.transport(request);
				// GitHub finishes the Pages build the push started.
				if (request.method !== "GET") world.finishBuild("built");
				return response;
			};
			const dist = mkdtempSync(join(tmpdir(), "hobo-site-dist-"));
			writeFileSync(join(dist, "index.html"), "<h1>HoBo</h1>\n");
			writeFileSync(join(dist, ".nojekyll"), "");
			const home = mkdtempSync(join(tmpdir(), "hobo-release-pages-"));
			await qualifySiteRelease({
				dist,
				home,
				env,
				seams: seams(withProbes(github, []), 700, fx.TOKEN),
			});
			const head = world.commits.get(world.head("gh-pages"));
			expect(head?.message).toBe(`deploy: ${COMMIT}`);
			expect(world.publishedTree()).toBeDefined();
			const report = JSON.parse(
				readFileSync(releaseReportPath(home, "pages"), "utf8"),
			);
			expect(report.channels.candidate.outcome).toBe("qualified");
			expect(report.channels.stable.outcome).toBe("qualified");
			// One branch commit, by compare-and-swap on the observed head.
			expect(
				world
					.mutations()
					.filter((r) => r.method === "POST" && r.url.endsWith("/git/commits")),
			).toHaveLength(1);
			expect(journalText(home)).not.toContain(fx.TOKEN);
		});

		it("Pages: candidate records one gh-pages commit, and stable promotes that Freight without another", async () => {
			const world = fx.githubWorld({ sourceBranch: "gh-pages" });
			const github: HttpTransport = async (request) => {
				const response = await world.transport(request);
				if (request.method !== "GET") world.finishBuild("built");
				return response;
			};
			const dist = mkdtempSync(join(tmpdir(), "hobo-site-dist-split-"));
			writeFileSync(join(dist, "index.html"), "<h1>HoBo</h1>\n");
			writeFileSync(join(dist, ".nojekyll"), "");
			const home = mkdtempSync(join(tmpdir(), "hobo-release-pages-split-"));
			const releaseSeams = {
				...seams(withProbes(github, []), 700, fx.TOKEN),
				now: clock(100),
			};
			await qualifySiteCandidate({
				dist,
				home,
				env,
				seams: releaseSeams,
			});
			const afterCandidate = JSON.parse(
				readFileSync(releaseReportPath(home, "pages"), "utf8"),
			);
			expect(afterCandidate.channels.candidate.outcome).toBe("qualified");
			expect(afterCandidate.channels.stable).toBeUndefined();
			const commits = () =>
				world
					.mutations()
					.filter((r) => r.method === "POST" && r.url.endsWith("/git/commits"));
			expect(commits()).toHaveLength(1);
			expect(world.commits.get(world.head("gh-pages"))?.message).toBe(
				`deploy: ${COMMIT}`,
			);
			await promoteSiteStable({ home, env, seams: releaseSeams });
			const afterStable = JSON.parse(
				readFileSync(releaseReportPath(home, "pages"), "utf8"),
			);
			expect(afterStable.freightId).toBe(afterCandidate.freightId);
			expect(afterStable.channels.stable.outcome).toBe("qualified");
			expect(commits()).toHaveLength(1);
			const journal = new DatabaseSync(join(home, "cd", "journal.sqlite"), {
				readOnly: true,
			});
			try {
				const evidence = journal
					.prepare(
						`SELECT type, json_extract(CAST(data AS TEXT), '$.campId') AS camp,
							json_extract(CAST(data AS TEXT), '$.verificationId') AS verification,
							json_extract(CAST(data AS TEXT), '$.spec.windowMs') AS window,
							json_extract(CAST(data AS TEXT), '$.verdict') AS verdict
						FROM events
						WHERE type IN ('verification.Started', 'verification.Completed', 'freight.Qualified')
						ORDER BY global_position`,
					)
					.all();
				expect(evidence.map((event) => event.type)).toEqual([
					"verification.Started",
					"verification.Completed",
					"freight.Qualified",
					"verification.Started",
					"verification.Completed",
					"freight.Qualified",
				]);
				for (const [offset, channel] of [
					[0, "candidate"],
					[3, "stable"],
				] as const) {
					const [started, completed, qualified] = evidence.slice(
						offset,
						offset + 3,
					);
					expect(started).toMatchObject({
						camp: `hobo-release/pages-${channel}`,
						window: "12000",
					});
					expect(completed).toMatchObject({
						verification: started?.verification,
						verdict: "VERIFICATION_VERDICT_PASS",
					});
					expect(qualified).toMatchObject({
						verification: started?.verification,
					});
				}
				expect(evidence[0]?.verification).not.toBe(evidence[3]?.verification);
			} finally {
				journal.close();
			}
			expect(journalText(home)).not.toContain(fx.TOKEN);
		});

		it.each([
			["workflow", false],
			["injected", true],
		])(
			"Pages: in-flight builds do not restart with %s credentials",
			async (_mode, injected) => {
				const world = fx.githubWorld({ sourceBranch: "gh-pages" });
				const seen: TransportRequest[] = [];
				const statuses: string[] = [];
				let reads = 0;
				const github: HttpTransport = async (request) => {
					if (
						request.method === "GET" &&
						request.url.endsWith("/pages/builds/latest")
					) {
						const build = world.builds.at(-1);
						if (build) {
							reads++;
							build.status =
								reads <= 3 ? "queued" : reads <= 6 ? "building" : "built";
							statuses.push(build.status);
						}
					}
					return world.transport(request);
				};
				const dist = mkdtempSync(join(tmpdir(), "hobo-pages-in-flight-"));
				writeFileSync(join(dist, "index.html"), "<h1>HoBo</h1>\n");
				const home = mkdtempSync(join(tmpdir(), "hobo-pages-workflow-token-"));
				const sharedSeams = {
					http: withProbes(github, seen),
					now: clock(),
					drive: { passes: 700, intervalMs: 0 },
				};
				const releaseSeams = injected
					? {
							...sharedSeams,
							credentials: githubAppInstallationToken(fx.TOKEN),
						}
					: sharedSeams;
				await qualifySiteRelease({
					dist,
					home,
					env: { ...env, GITHUB_TOKEN: fx.TOKEN },
					seams: releaseSeams,
				});
				expect(statuses).toContain("queued");
				expect(statuses).toContain("building");
				expect(statuses).toContain("built");
				expect(
					world
						.mutations()
						.filter(
							(request) =>
								request.method === "POST" &&
								request.url.endsWith("/pages/builds"),
						),
				).toHaveLength(0);
				const builds = seen.filter(
					(request) =>
						request.method === "GET" &&
						request.url.endsWith("/pages/builds/latest"),
				);
				expect(builds.length).toBeGreaterThan(6);
				expect(
					builds.every(
						(request) => request.headers.authorization === `Bearer ${fx.TOKEN}`,
					),
				).toBe(true);
				const report = JSON.parse(
					readFileSync(releaseReportPath(home, "pages"), "utf8"),
				);
				expect(report.channels.candidate.outcome).toBe("qualified");
				expect(report.channels.stable.outcome).toBe("qualified");
				expect(journalText(home)).not.toContain(fx.TOKEN);
			},
		);

		it("Pages: workflow credentials authenticate the release probe", async () => {
			const world = fx.githubWorld({ sourceBranch: "gh-pages" });
			const seen: TransportRequest[] = [];
			const github: HttpTransport = async (request) => {
				const response = await world.transport(request);
				if (request.method !== "GET") world.finishBuild("built");
				return response;
			};
			const dist = mkdtempSync(join(tmpdir(), "hobo-site-dist-"));
			writeFileSync(join(dist, "index.html"), "<h1>HoBo</h1>\n");
			const home = mkdtempSync(join(tmpdir(), "hobo-release-pages-"));
			await qualifySiteRelease({
				dist,
				home,
				env: { ...env, GITHUB_TOKEN: fx.TOKEN },
				seams: {
					http: withProbes(github, seen, world),
					now: clock(),
					drive: { passes: 700, intervalMs: 0 },
				},
			});
			const probes = seen.filter(
				(request) =>
					request.headers["user-agent"] === "hobo-cd-probe" &&
					request.url.endsWith("/pages/builds/latest"),
			);
			expect(probes.length).toBeGreaterThan(0);
			expect(
				probes.every(
					(request) => request.headers.authorization === `Bearer ${fx.TOKEN}`,
				),
			).toBe(true);
		});

		it("Pages: 8-minute delayed build still qualifies", async () => {
			const world = fx.githubWorld({ sourceBranch: "gh-pages" });
			let at = Date.parse("2026-11-12T00:00:00Z");
			let buildStartedAtMs: number | undefined;
			let buildDelayMs = 0;
			const now = () => {
				at += 10_000;
				if (
					buildStartedAtMs !== undefined &&
					buildDelayMs === 0 &&
					at - buildStartedAtMs > 480_000
				) {
					buildDelayMs = at - buildStartedAtMs;
					world.finishBuild("built");
				}
				return at;
			};
			const github: HttpTransport = async (request) => {
				const response = await world.transport(request);
				if (
					(request.method === "POST" && request.url.endsWith("/git/refs")) ||
					(request.method === "PATCH" &&
						request.url.endsWith("/git/refs/heads/gh-pages"))
				) {
					buildStartedAtMs = at;
					const build = world.builds.at(-1);
					if (build) build.status = "queued";
				}
				return response;
			};
			const dist = mkdtempSync(join(tmpdir(), "hobo-site-dist-"));
			writeFileSync(join(dist, "index.html"), "<h1>HoBo</h1>\n");
			const home = mkdtempSync(join(tmpdir(), "hobo-release-pages-"));
			await qualifySiteRelease({
				dist,
				home,
				env,
				seams: {
					http: withProbes(github, []),
					now,
					drive: { ...releaseDriveFor("pages"), intervalMs: 0 },
					credentials: githubAppInstallationToken(fx.TOKEN),
				},
			});
			expect(buildDelayMs).toBeGreaterThan(480_000);
			const report = JSON.parse(
				readFileSync(releaseReportPath(home, "pages"), "utf8"),
			);
			expect(report.channels.candidate.outcome).toBe("qualified");
			expect(report.channels.stable.outcome).toBe("qualified");
		});

		it("Pages: build never completes fails closed", async () => {
			const world = fx.githubWorld({ sourceBranch: "gh-pages" });
			const dist = mkdtempSync(join(tmpdir(), "hobo-site-dist-"));
			writeFileSync(join(dist, "index.html"), "<h1>HoBo</h1>\n");
			const home = mkdtempSync(join(tmpdir(), "hobo-release-pages-"));
			await expect(
				qualifySiteRelease({
					dist,
					home,
					env,
					seams: {
						http: withProbes(world.transport, []),
						now: clock(60_000),
						drive: { ...releaseDriveFor("pages"), intervalMs: 0 },
						credentials: githubAppInstallationToken(fx.TOKEN),
					},
				}),
			).rejects.toThrow(/blocked/u);
			const report = JSON.parse(
				readFileSync(releaseReportPath(home, "pages"), "utf8"),
			);
			expect(report.channels.candidate.outcome).toBe("blocked");
			expect(report.channels.candidate.codes).toContain(
				"rollout-progress-deadline",
			);
		});

		it("Pages: a healthy observation followed by drift cannot qualify in the short window", async () => {
			const world = fx.githubWorld({ sourceBranch: "gh-pages" });
			const probeBuilds: string[] = [];
			const github: HttpTransport = async (request) => {
				const response = await world.transport(request);
				if (request.method !== "GET") world.finishBuild("built");
				if (
					request.headers["user-agent"] === "hobo-cd-probe" &&
					request.url.endsWith("/pages/builds/latest")
				) {
					probeBuilds.push(request.url);
					if (probeBuilds.length > 1) {
						return {
							...response,
							body: JSON.stringify({ status: "built", commit: COMMIT }),
						};
					}
				}
				return response;
			};
			const dist = mkdtempSync(join(tmpdir(), "hobo-site-dist-drift-"));
			writeFileSync(join(dist, "index.html"), "<h1>HoBo</h1>\n");
			const home = mkdtempSync(join(tmpdir(), "hobo-release-pages-drift-"));
			await expect(
				qualifySiteCandidate({
					dist,
					home,
					env,
					seams: seams(withProbes(github, []), 700, fx.TOKEN),
				}),
			).rejects.toThrow(/blocked/u);
			expect(probeBuilds.length).toBeGreaterThanOrEqual(2);
			const report = JSON.parse(
				readFileSync(releaseReportPath(home, "pages"), "utf8"),
			);
			expect(report.channels.candidate).toMatchObject({
				outcome: "blocked",
				codes: expect.arrayContaining(["rollout-verification-failed"]),
			});
			expect(report.channels.stable).toBeUndefined();
		});

		it("Pages: build errored fails closed", async () => {
			const world = fx.githubWorld({ sourceBranch: "gh-pages" });
			const github: HttpTransport = async (request) => {
				const response = await world.transport(request);
				if (
					(request.method === "POST" && request.url.endsWith("/git/refs")) ||
					(request.method === "PATCH" &&
						request.url.endsWith("/git/refs/heads/gh-pages"))
				) {
					world.finishBuild("errored");
				}
				return response;
			};
			const dist = mkdtempSync(join(tmpdir(), "hobo-site-dist-"));
			writeFileSync(join(dist, "index.html"), "<h1>HoBo</h1>\n");
			const home = mkdtempSync(join(tmpdir(), "hobo-release-pages-"));
			await expect(
				qualifySiteRelease({
					dist,
					home,
					env,
					seams: {
						http: withProbes(github, []),
						now: clock(60_000),
						drive: { ...releaseDriveFor("pages"), intervalMs: 0 },
						credentials: githubAppInstallationToken(fx.TOKEN),
					},
				}),
			).rejects.toThrow(/blocked/u);
			const report = JSON.parse(
				readFileSync(releaseReportPath(home, "pages"), "utf8"),
			);
			expect(report.channels.candidate.outcome).toBe("blocked");
			expect(
				world
					.mutations()
					.filter(
						(request) =>
							request.method === "POST" &&
							request.url.endsWith("/pages/builds"),
					),
			).toHaveLength(0);
		});

		it("npm: scoped OIDC candidate publishes the signed tarball and stable observes anonymously", async () => {
			const { npm, signer, sigstore } = fx;
			const world = npm.registryWorld({
				publicReads: true,
				bearer: npm.PUBLISH_TOKEN,
				idToken: npm.ID_TOKEN,
			});
			const seen: TransportRequest[] = [];
			const fixtures = {
				...seams(withProbes(world.transport, seen)),
				credentials: npmOidcToken(npm.ID_TOKEN),
			};
			const build = signer.githubActionsBuild({
				GITHUB_SERVER_URL: "https://github.com",
				GITHUB_REPOSITORY: `${OWNER}/${REPO}`,
				GITHUB_REPOSITORY_ID: "1",
				GITHUB_REPOSITORY_OWNER_ID: "2",
				GITHUB_WORKFLOW_REF: `${OWNER}/${REPO}/.github/workflows/release-hobo.yml@refs/heads/main`,
				GITHUB_REF: "refs/heads/main",
				GITHUB_SHA: COMMIT,
				GITHUB_EVENT_NAME: "push",
				GITHUB_RUN_ID: "42",
				GITHUB_RUN_ATTEMPT: "1",
				RUNNER_ENVIRONMENT: "github-hosted",
			});
			const root = sigstore.createTestTrustRoot();
			const signed = await signer.signNpmProvenance(
				{ name: npm.NAME, version: "1.2.3", tarball: npm.TARBALL },
				build,
				async (payload) =>
					sigstore.actionsAttestBundle(root, {
						statement: Buffer.from(payload),
						signedAtMs: Date.parse("2026-11-12T00:00:00Z"),
						san: signer.githubWorkflowIdentity(build),
					}),
			);
			const home = mkdtempSync(join(tmpdir(), "hobo-release-npm-"));
			const { verdict } = await qualifyReleaseCandidate({
				home,
				family: "npm",
				env,
				seams: fixtures,
				stored: [
					{
						name: `${npm.NAME}@1.2.3`,
						kind: "ARTIFACT_KIND_PACKAGE",
						mediaType: "application/gzip",
						bytes: npm.TARBALL,
					},
					{
						name: `${npm.NAME}@1.2.3.sigstore`,
						kind: "ARTIFACT_KIND_STATIC_ASSETS",
						mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
						bytes: signed.bundle,
					},
				],
				labels: { "hobo.cd/npm.dist-tag": "alpha" },
			});
			expect(verdict.outcome).toBe("qualified");
			const published = world.packument();
			expect(published?.["dist-tags"]?.alpha).toBe("1.2.3");
			expect(published?.versions?.["1.2.3"]?.dist.attestations).toBeDefined();
			// The publish carried exactly the signed bundle, with the token.
			const put = world.requests.find(
				(r) => r.method === "PUT" && r.body?.includes("_attachments"),
			);
			expect(put?.headers.authorization).toBe(`Bearer ${npm.PUBLISH_TOKEN}`);
			const exchange = world.requests.find(
				(r) => r.method === "POST" && r.url.includes("/oidc/token/exchange/"),
			);
			expect(new URL(exchange?.url ?? "").pathname).toBe(
				`/-/npm/v1/oidc/token/exchange/package/${npm.NAME.replace("/", "%2f")}`,
			);
			expect(exchange?.headers.authorization).toBe(`Bearer ${npm.ID_TOKEN}`);
			expect(published?.versions?.["1.2.3"]?.dist.integrity).toBe(
				`sha512-${createHash("sha512").update(npm.TARBALL).digest("base64")}`,
			);
			if (!put) throw new Error("npm publish PUT was not recorded");
			const putIndex = world.requests.indexOf(put);
			expect(
				world.requests
					.slice(putIndex + 1)
					.some((r) => r.method === "GET" && r.url.includes("?write=true")),
			).toBe(true);
			const attachments = JSON.parse(put?.body ?? "{}")._attachments;
			expect(attachments[`${npm.NAME}-1.2.3.sigstore`]?.data).toBe(
				new TextDecoder().decode(signed.bundle),
			);
			// The Freight carries the bundle by digest, next to its tarball.
			const manifest = JSON.parse(
				readFileSync(join(home, "release-freight-npm.manifest.json"), "utf8"),
			);
			expect(manifest.artifacts.map((a: { name: string }) => a.name)).toContain(
				`${npm.NAME}@1.2.3.sigstore`,
			);
			// Stable re-observes the public package without the npm token.
			const before = world.requests.length;
			expect(await promoteReleaseStable(home, env, fixtures)).toBe(true);
			const stableReads = world.requests.slice(before);
			expect(stableReads.length).toBeGreaterThan(0);
			expect(stableReads.every((r) => r.method === "GET")).toBe(true);
			expect(
				stableReads.every((r) => r.headers.authorization === undefined),
			).toBe(true);
			expect(journalText(home)).not.toContain(npm.PUBLISH_TOKEN);
			expect(journalText(home)).not.toContain(npm.ID_TOKEN);
		});

		it("npm: a tarball without its Sigstore bundle blocks; nothing reaches the registry and nothing else publishes", async () => {
			const npmCalls: TransportRequest[] = [];
			const http = withProbes(async (request) => {
				npmCalls.push(request);
				return { status: 500, headers: {}, body: "" };
			}, []);
			const home = mkdtempSync(join(tmpdir(), "hobo-release-npm-"));
			await expect(
				qualifyReleaseCandidate({
					home,
					family: "npm",
					env,
					seams: {
						...seams(http),
						credentials: npmOidcToken("eyJ.a.b"),
					},
					stored: [
						{
							name: `@hobo-labs/core@${VERSION}`,
							kind: "ARTIFACT_KIND_PACKAGE",
							mediaType: "application/gzip",
							bytes: new TextEncoder().encode("tarball"),
						},
					],
					labels: { "hobo.cd/npm.dist-tag": "alpha" },
				}),
			).rejects.toThrow(/blocked: npm-provenance-bundle-missing/);
			expect(npmCalls).toEqual([]);
		});

		it("npm: a package artifact the Camp cannot bind blocks (catalog-binding-invalid)", async () => {
			const npmCalls: TransportRequest[] = [];
			const http = withProbes(async (request) => {
				npmCalls.push(request);
				return { status: 500, headers: {}, body: "" };
			}, []);
			const home = mkdtempSync(join(tmpdir(), "hobo-release-npm-"));
			await expect(
				qualifyReleaseCandidate({
					home,
					family: "npm",
					env,
					seams: seams(http),
					stored: [
						{
							// Not <package>@<version>: the npm Camp cannot bind it.
							name: "hobo-labs-core.tgz",
							kind: "ARTIFACT_KIND_PACKAGE",
							mediaType: "application/gzip",
							bytes: new TextEncoder().encode("tarball"),
						},
					],
					labels: { "hobo.cd/npm.dist-tag": "alpha" },
				}),
			).rejects.toThrow(/blocked: catalog-binding-invalid/);
			const report = JSON.parse(
				readFileSync(releaseReportPath(home, "npm"), "utf8"),
			);
			expect(report.channels.candidate.outcome).toBe("blocked");
			expect(npmCalls).toEqual([]);
		});
	},
);

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("release topology module", () => {
	it("is checked in where --yard and pipeline apply name it", () => {
		expect(existsSync(RELEASE_DELIVERY_MODULE)).toBe(true);
	});
});
