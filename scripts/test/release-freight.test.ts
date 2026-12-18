import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { camps, pipelines } from "../../deploy/release/train.delivery.ts";
import {
	formatReleaseFreightBlockedReason,
	parseReleaseFreightAuthorMessage,
	releaseFreightStructuredFromFields,
} from "../../packages/internal/providers/cd/release/src/release-freight-detail.ts";
import { loadLanes } from "../ci/ci-lanes.mts";
import { RELEASE_CONTRACT_TESTS } from "../ci/scripts-test-selection.mts";
import { isManualVerificationTest } from "../lib/manual-verification-tests.mts";
import { loadReleaseOciManifest } from "../lib/release-oci-contract.mts";
import { loadReleasePathFilters } from "../lib/release-path-filters.mts";
import {
	announceVerdict,
	awaitReleasePagesWall,
	classifyRelease,
	githubApiProbeTransport,
	isRetryableReleaseBlock,
	PAGES_RELEASE_VERIFICATION_PROGRESS_MS,
	PAGES_RELEASE_VERIFICATION_WINDOW_MS,
	promoteReleaseFreight,
	RELEASE_DRIVE_PAGES,
	RELEASE_PAGES_WALL_BUDGET_MS_DEFAULT,
	RELEASE_PROMOTION_TIMEOUT,
	RELEASE_RETRYABLE_BLOCK_PASSES,
	type ReleaseCd,
	type ReleaseDriveState,
	type ReleaseHttpTransport,
	releaseBlockedRealizerMessage,
	releaseCampId,
	releaseCampRealizeScope,
	releaseDeclaration,
	releaseDriveFor,
	releaseFreightManifest,
	releasePagesWallBudgetMs,
	releaseSource,
	releaseWorkflowCredentials,
	releaseWorkflowGithubAppScopeAllowed,
	siteTree,
	startReleasePagesWall,
} from "../release/create-github-release.mts";

type TransportRequest = Parameters<ReleaseHttpTransport>[0];

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const DIGEST = `sha256:${"a".repeat(64)}`;

const source = releaseSource({
	GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
	HOBO_RELEASE_REVISION: COMMIT,
	GITHUB_REF: "refs/heads/main",
	GITHUB_RUN_ID: "42",
});

describe("releaseWorkflowCredentials", () => {
	it("allows only release-probe and declared release cd-realize camp scopes", () => {
		expect(releaseWorkflowGithubAppScopeAllowed("release-probe")).toBe(true);
		expect(
			releaseWorkflowGithubAppScopeAllowed(
				"cd-realize:hobo-release/oci-candidate",
			),
		).toBe(true);
		expect(
			releaseWorkflowGithubAppScopeAllowed(
				"cd-realize:hobo-release-oci/oci-candidate",
			),
		).toBe(false);
		expect(
			releaseWorkflowGithubAppScopeAllowed(
				"cd-realize:hobo-release/pages-candidate",
			),
		).toBe(true);
		expect(
			releaseWorkflowGithubAppScopeAllowed("cd-realize:hobo-release-oci"),
		).toBe(false);
		expect(releaseWorkflowGithubAppScopeAllowed("registry:evil:pull")).toBe(
			false,
		);
	});

	it("resolves github-app:// for the job repository from GITHUB_TOKEN only", async () => {
		const credentials = releaseWorkflowCredentials({
			GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
			GITHUB_TOKEN: "synthetic-job-token",
		});
		await expect(
			credentials.resolve("github-app://Hobo-Labs/HoBo", "release-probe"),
		).resolves.toEqual({ token: "synthetic-job-token" });
		await expect(
			credentials.resolve("github-app://Other/Repo", "release-probe"),
		).rejects.toMatchObject({ detailKind: "repository-mismatch" });
		await expect(
			credentials.resolve("github-app://Hobo-Labs/HoBo", "evil-scope"),
		).rejects.toMatchObject({ detailKind: "scope-not-allowed" });
		await expect(
			credentials.resolve(
				"github-app://Hobo-Labs/HoBo",
				"cd-realize:hobo-release/pages-candidate",
			),
		).resolves.toEqual({ token: "synthetic-job-token" });
		await expect(
			releaseWorkflowCredentials({
				GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
			}).resolve("github-app://Hobo-Labs/HoBo", "release-probe"),
		).rejects.toMatchObject({ detailKind: "missing-GITHUB_TOKEN" });
		await expect(
			releaseWorkflowCredentials({
				GITHUB_REPOSITORY: "",
				GITHUB_TOKEN: "synthetic-job-token",
			}).resolve("github-app://Hobo-Labs/HoBo", "release-probe"),
		).rejects.toMatchObject({ detailKind: "missing-GITHUB_REPOSITORY" });
	});
});

describe("releaseFreightManifest", () => {
	it("writes hobo.freight-manifest/v1 for one release family with the release source", () => {
		const manifest = releaseFreightManifest({
			family: "oci",
			declarationHash: DIGEST,
			source,
			artifacts: [
				{
					name: "hobo-sdk",
					kind: "ARTIFACT_KIND_OCI_IMAGE",
					digest: DIGEST,
					coordinate: `ghcr.io/hobo-labs/hobo/hobo-sdk@${DIGEST}`,
					ecosystem: "oci",
					mediaType: "application/vnd.oci.image.index.v1+json",
				},
			],
			labels: { "hobo.release/ref": "v0.0.0-alpha.1" },
		});
		expect(manifest.schemaVersion).toBe("hobo.freight-manifest/v1");
		expect(manifest.bindle).toBe("hobo-release-oci");
		expect(manifest.source).toMatchObject({
			repository: "Hobo-Labs/HoBo",
			commit: COMMIT,
			ciSystem: "github-actions",
			ciRunId: "42",
		});
		expect(manifest.labels["hobo.release/family"]).toBe("oci");
		expect(manifest.artifacts[0]?.coordinate).toContain("@sha256:");
	});

	it("refuses a release source whose commit is not a git sha", () => {
		expect(() =>
			releaseSource({
				GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
				HOBO_RELEASE_REVISION: "main",
			}),
		).toThrow(/commit/);
	});
});

describe("release topology names", () => {
	it("names one candidate and one stable Camp per family in the hobo-release Yard", () => {
		expect(releaseCampId("npm", "candidate")).toBe(
			"hobo-release/npm-candidate",
		);
		expect(releaseCampId("pages", "stable")).toBe("hobo-release/pages-stable");
	});

	it("declares each family as one resource on the product its Camps realize", () => {
		expect(releaseDeclaration("oci").resources.release).toEqual({
			type: "data.v1",
			port: "hobo:oci-registry.image/v1",
		});
		expect(releaseDeclaration("npm").resources.release.port).toBe(
			"hobo:npm.package-version/v1",
		);
		expect(releaseDeclaration("pages").resources.release.port).toBe(
			"hobo:github.pages-site/v1",
		);
	});

	it("sizes the Pages drive from convergence, verification, and one poll interval", () => {
		const drive = releaseDriveFor("pages");
		expect(drive).toEqual(RELEASE_DRIVE_PAGES);
		expect(RELEASE_DRIVE_PAGES.passes).toBe(428);
		expect(PAGES_RELEASE_VERIFICATION_PROGRESS_MS).toBe(840_000);
		const drivenMs = (drive.passes - 1) * drive.intervalMs;
		expect(drivenMs).toBe(
			PAGES_RELEASE_VERIFICATION_PROGRESS_MS +
				PAGES_RELEASE_VERIFICATION_WINDOW_MS +
				drive.intervalMs,
		);
	});

	it("does not accept a Pages build probe without workflow credentials", async () => {
		let calls = 0;
		const inner = async () => {
			calls++;
			return {
				status: 200,
				headers: {},
				body: JSON.stringify({ status: "built", commit: COMMIT }),
			};
		};
		const probe = githubApiProbeTransport(undefined, inner);
		const result = await probe({
			method: "GET",
			url: "https://api.github.com/repos/Hobo-Labs/HoBo/pages/builds/latest",
			headers: {},
			timeoutMs: 5000,
			maxResponseBytes: 1024,
		});
		expect(result.status).toBe(404);
		expect(calls).toBe(0);
	});

	it("authenticates GitHub probes and accepts only a built Pages head", async () => {
		const seen: TransportRequest[] = [];
		const build = { status: "building", commit: COMMIT };
		let head = COMMIT;
		const inner = async (request: TransportRequest) => {
			seen.push(request);
			if (request.url.endsWith("/pages/builds/latest"))
				return { status: 200, headers: {}, body: JSON.stringify(build) };
			if (request.url.endsWith("/git/ref/heads/gh-pages"))
				return {
					status: 200,
					headers: {},
					body: JSON.stringify({ object: { sha: head } }),
				};
			return { status: 200, headers: {}, body: "{}" };
		};
		const probe = githubApiProbeTransport("release-probe-token", inner);
		const latestBuild = () =>
			probe({
				method: "GET",
				url: "https://api.github.com/repos/Hobo-Labs/HoBo/pages/builds/latest",
				headers: {},
				timeoutMs: 5_000,
				maxResponseBytes: 1_048_576,
			});
		expect((await latestBuild()).status).toBe(404);
		build.status = "built";
		head = "f".repeat(40);
		expect((await latestBuild()).status).toBe(404);
		head = COMMIT;
		expect((await latestBuild()).status).toBe(200);
		await probe({
			method: "GET",
			url: "https://registry.npmjs.org/-/ping",
			headers: {},
			timeoutMs: 5_000,
			maxResponseBytes: 1_048_576,
		});
		expect(seen).toHaveLength(6);
		for (const request of seen.slice(0, 5)) {
			expect(request.headers.authorization).toBe("Bearer release-probe-token");
			expect(request.headers.accept).toBe("application/vnd.github+json");
			expect(request.maxResponseBytes).toBeLessThan(64 * 1024);
		}
		expect(seen[5]?.headers.authorization).toBeUndefined();
	});

	it.each(["queued", "building", "errored"])(
		"rejects a %s Pages build as unhealthy in the probe transport",
		async (status) => {
			const seen: TransportRequest[] = [];
			const inner = async (request: TransportRequest) => {
				seen.push(request);
				return {
					status: 200,
					headers: {},
					body: JSON.stringify({ status, commit: COMMIT }),
				};
			};
			const request: TransportRequest = {
				method: "GET",
				url: "https://api.github.com/repos/Hobo-Labs/HoBo/pages/builds/latest",
				headers: { "user-agent": "hobo-cd-probe" },
				timeoutMs: 5_000,
				maxResponseBytes: 1_048_576,
			};
			const result = await githubApiProbeTransport(
				"probe-token",
				inner,
			)(request);
			expect(result.status).toBe(404);
			expect(seen).toHaveLength(1);
			expect(seen[0]?.headers.authorization).toBe("Bearer probe-token");
		},
	);

	it("passes other GitHub requests through without changing them", async () => {
		const seen: TransportRequest[] = [];
		const inner = async (request: TransportRequest) => {
			seen.push(request);
			return { status: 202, headers: {}, body: "queued" };
		};
		const request: TransportRequest = {
			method: "POST",
			url: "https://api.github.com/repos/Hobo-Labs/HoBo/pages/builds",
			headers: { accept: "application/json" },
			timeoutMs: 5_000,
			maxResponseBytes: 1_048_576,
		};
		expect(
			await githubApiProbeTransport("probe-token", inner)(request),
		).toEqual({
			status: 202,
			headers: {},
			body: "queued",
		});
		expect(seen).toEqual([request]);
	});

	it("binds the GitHub Camps to HoBo's GitHub App installation on the release repository", () => {
		const githubCamps = camps.filter(
			(camp) =>
				camp.labels["hobo.release/family"] === "oci" ||
				camp.labels["hobo.release/family"] === "pages",
		);
		expect(githubCamps).toHaveLength(4);
		for (const camp of githubCamps)
			expect(camp.labels["hobo.cd/credential-ref"]).toMatch(
				/^github-app:\/\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/u,
			);
	});

	it("probes the latest Pages build for every promotion node", () => {
		const pagesCamp = camps.find(
			(camp) => camp.logicalId === "hobo-release/pages-candidate",
		);
		expect(pagesCamp).toBeDefined();
		const pagesRepository =
			pagesCamp && "hobo.cd/github.repository" in pagesCamp.labels
				? pagesCamp.labels["hobo.cd/github.repository"]
				: undefined;
		expect(pagesRepository).toBeDefined();
		const pagesBuildProbe = `https://api.github.com/repos/${pagesRepository}/pages/builds/latest`;
		const pages = pipelines.find(
			(pipeline) => pipeline.name === "hobo-release-pages",
		);
		expect(pages).toBeDefined();
		for (const node of pages?.nodes ?? []) {
			expect(node.verification).toMatchObject({
				windowMs: String(PAGES_RELEASE_VERIFICATION_WINDOW_MS),
				progressDeadlineMs: String(PAGES_RELEASE_VERIFICATION_PROGRESS_MS),
				requiredObservations: 2,
				failOnNoData: true,
			});
			expect(node.verification.windowMs).toBe("12000");
			expect(node.verification.probes[0]).toMatchObject({
				urlRef: pagesBuildProbe,
				expectStatus: 200,
				intervalMs: "5000",
				minSuccessRatio: 1,
			});
		}
	});
});

describe("releaseCampRealizeScope", () => {
	it("uses logical Camp ids so conductor scopes match pipeline promotion ids", () => {
		const pages = camps.find(
			(camp) => camp.logicalId === "hobo-release/pages-candidate",
		);
		expect(pages).toBeDefined();
		if (!pages) throw new Error("release catalog lacks the Pages camp");
		expect(releaseCampRealizeScope(pages)).toBe(
			"cd-realize:hobo-release/pages-candidate",
		);
	});
});

describe("releaseBlockedRealizerMessage", () => {
	it("reports only allowlisted OCI operation and HTTP status without leaking provider text", () => {
		const digest = `sha256:${"a".repeat(64)}`;
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "RESOLVER_PROVIDER_REJECTED",
					message: `upload blob ${digest} answered HTTP 403 (DENIED)`,
				},
			]),
		).toBe("RESOLVER_PROVIDER_REJECTED: oci operation=upload blob http=403");
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "RESOLVER_PROVIDER_REJECTED",
					message: "token realm for registry ghcr.io answered HTTP 401",
				},
			]),
		).toBe("RESOLVER_PROVIDER_REJECTED: oci operation=token exchange http=401");
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "RESOLVER_PROVIDER_REJECTED",
					message: `upload blob ${digest} answered HTTP 403 (DENIED) secret=ghp_should_not_be_printed`,
				},
			]),
		).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "RESOLVER_PROVIDER_REJECTED",
					message: `blob ${digest} is 200 bytes, over the 100-byte transport bound`,
				},
			]),
		).toBe("RESOLVER_PROVIDER_REJECTED: oci blob-too-large");
	});

	it("labels blocked reasons with stable codes and structured credential-scope fields", () => {
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "realize-failed",
					message:
						"release Freight refuses github-app://Hobo-Labs/HoBo: scope cd-realize:hobo-release/pages-candidate is not allowed for workflow github-app credentials",
				},
			]),
		).toBe(
			"realize-failed: credential=github-app://Hobo-Labs/HoBo scope=cd-realize:hobo-release/pages-candidate scope-not-allowed",
		);
	});

	it("rejects injected legacy author strings (Muse probes)", () => {
		const npmToken = `npm_${randomBytes(12).toString("hex")}`;
		const jwtPayload = randomBytes(16).toString("base64url");
		const jwt = `eyJhbGciOiJIUzI1NiJ9.${jwtPayload}.${randomBytes(20).toString("base64url")}`;
		const injectedScope = [
			"cd-realize:hobo-release/pages-candidate",
			"::error::INJECTED",
			npmToken,
		].join("\n");
		const allowed = new Set([
			"release-probe",
			"cd-realize:hobo-release/pages-candidate",
		]);
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "realize-failed",
					message: `release Freight refuses ${npmToken}: scope cd-realize:hobo-release/pages-candidate is not allowed for workflow github-app credentials`,
				},
			]),
		).toBe("realize-failed");
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "realize-failed",
					message: `release Freight refuses github-app://Hobo-Labs/HoBo: scope ${jwt} is not allowed for workflow github-app credentials`,
				},
			]),
		).toBe("realize-failed");
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "realize-failed",
					message: `release Freight refuses github-app://Hobo-Labs/HoBo: scope ${injectedScope} is not allowed for workflow github-app credentials`,
				},
			]),
		).toBe("realize-failed");
		expect(
			parseReleaseFreightAuthorMessage(
				`release Freight refuses github-app://Hobo-Labs/HoBo: scope ${injectedScope} is not allowed for workflow github-app credentials`,
				allowed,
			),
		).toBeUndefined();
	});

	it("uses typed structured fields without parsing author text", () => {
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "realize-failed",
					structured: {
						credentialRef: "github-app://Hobo-Labs/HoBo",
						requestedScope: "cd-realize:hobo-release/pages-candidate",
						detailKind: "scope-not-allowed",
					},
				},
			]),
		).toBe(
			"realize-failed: credential=github-app://Hobo-Labs/HoBo scope=cd-realize:hobo-release/pages-candidate scope-not-allowed",
		);
	});

	it("falls back to codes alone for non-release provider text", () => {
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "RESOLVER_PROVIDER_REJECTED",
					message:
						"registry ghcr.io redirected a blob read to pkg-containers.githubusercontent.com",
				},
			]),
		).toBe("RESOLVER_PROVIDER_REJECTED");
	});

	it("formats structured oci-registry refusals for release logs", () => {
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "RESOLVER_PROVIDER_REJECTED",
					structured: {
						credentialRef: "owner://GHCR_PUBLISH",
						requestedScope: "POST:403",
						detailKind: "oci-http-status",
					},
				},
			]),
		).toBe(
			"RESOLVER_PROVIDER_REJECTED: provider=oci-registry oci-reason=oci-http-status credential=owner://GHCR_PUBLISH http=POST:403",
		);
	});

	it("names the refused registry operation next to a structured oci-registry refusal", () => {
		expect(
			releaseBlockedRealizerMessage([
				{
					code: "RESOLVER_PROVIDER_REJECTED",
					message: "read blob upload status answered HTTP 303",
					structured: {
						credentialRef: "github-app://Hobo-Labs/HoBo",
						requestedScope: "GET:303",
						detailKind: "oci-http-status",
					},
				},
			]),
		).toBe(
			"RESOLVER_PROVIDER_REJECTED: provider=oci-registry oci-reason=oci-http-status credential=github-app://Hobo-Labs/HoBo http=GET:303 (oci operation=read blob upload status http=303)",
		);
	});

	it("does not echo an upload location when oci detail is not a closed scope", () => {
		const token = `npm_${randomBytes(8).toString("hex")}`;
		const session = randomBytes(8).toString("hex");
		const location = `https://uploads.example/v2/app/blobs/uploads/${session}?_state=${token}`;
		const line = releaseBlockedRealizerMessage([
			{
				code: "RESOLVER_PROVIDER_REJECTED",
				message: location,
				structured: {
					credentialRef: "owner://GHCR_PUBLISH",
					requestedScope: location,
					detailKind: "oci-upload-foreign-host",
				},
			},
		]);
		expect(line).toBe("RESOLVER_PROVIDER_REJECTED");
		expect(line).not.toContain(token);
		expect(line).not.toContain("_state");
		expect(line).not.toContain(session);
	});
});

describe("release credential scope during catalog realizes", () => {
	it("matches pipeline logical camp ids the catalog resolver passes to credentials.resolve", async () => {
		const pages = camps.find(
			(camp) => camp.logicalId === "hobo-release/pages-candidate",
		);
		expect(pages).toBeDefined();
		if (!pages) throw new Error("release catalog lacks the Pages camp");
		const credentials = releaseWorkflowCredentials({
			GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
			GITHUB_TOKEN: "synthetic-job-token",
		});
		const catalogScope = `cd-realize:${pages.logicalId}`;
		const physicalScope = `cd-realize:${pages.campId}`;
		await expect(
			credentials.resolve(`github-app://${"Hobo-Labs/HoBo"}`, catalogScope),
		).resolves.toEqual({ token: "synthetic-job-token" });
		await expect(
			credentials.resolve(`github-app://${"Hobo-Labs/HoBo"}`, physicalScope),
		).rejects.toMatchObject({ detailKind: "scope-not-allowed" });
	});
});

describe("classifyRelease", () => {
	it("qualifies only a promoted release", () => {
		expect(
			classifyRelease("p", { state: "PROMOTION_STATE_PROMOTED", reasons: [] })
				?.outcome,
		).toBe("qualified");
	});

	it("keeps driving while nothing is decided", () => {
		expect(
			classifyRelease("p", {
				state: "PROMOTION_STATE_ROLLING_OUT",
				reasons: [],
				observed: "RECONCILE_STATUS_CONVERGING",
			}),
		).toBeUndefined();
	});

	it("blocks a named npm provider limit too: there is no fallback publisher", () => {
		for (const code of [
			"npm-provenance-bundle-missing",
			"npm-oidc-scoped-unsupported",
			"catalog-binding-invalid",
			"RESOLVER_PRODUCT_UNSUPPORTED",
		])
			expect(
				classifyRelease("p", {
					state: "PROMOTION_STATE_ROLLING_OUT",
					reasons: [],
					observed: "RECONCILE_STATUS_BLOCKED",
					observedReasons: [{ code, message: "refused" }],
				}),
			).toMatchObject({ outcome: "blocked", codes: [code] });
	});

	it("blocks any other realizer refusal and any terminal failure (fail closed)", () => {
		expect(
			classifyRelease("p", {
				state: "PROMOTION_STATE_ROLLING_OUT",
				reasons: [],
				observed: "RECONCILE_STATUS_BLOCKED",
				observedReasons: [
					{ code: "RESOLVER_PROVIDER_REJECTED", message: "tag held" },
				],
			})?.outcome,
		).toBe("blocked");
		expect(
			classifyRelease("p", {
				state: "PROMOTION_STATE_REJECTED",
				reasons: [{ code: "planning-camp-unknown", message: "" }],
			}),
		).toMatchObject({ outcome: "blocked", codes: ["planning-camp-unknown"] });
	});

	it("redacts runtime-generated credentials from blocked Freight messages", () => {
		const payload = randomBytes(16).toString("base64url");
		const synthetic = `eyJhbGciOiJIUzI1NiJ9.${payload}.${randomBytes(24).toString("base64url")}`;
		const raw = `ghcr publish refused bearer ${synthetic}`;
		const verdict = classifyRelease("p", {
			state: "PROMOTION_STATE_ROLLING_OUT",
			reasons: [],
			observed: "RECONCILE_STATUS_BLOCKED",
			observedReasons: [{ code: "RESOLVER_PROVIDER_REJECTED", message: raw }],
		});
		expect(verdict?.message).not.toContain(synthetic);
		expect(verdict?.message).not.toContain(payload);
		expect(verdict?.message).toBe("RESOLVER_PROVIDER_REJECTED");
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			announceVerdict(
				"oci",
				"candidate",
				"f",
				verdict ?? {
					outcome: "blocked",
					codes: [],
					message: "",
					promotionId: "p",
				},
				{},
			);
			expect(error.mock.calls[0]?.[0]).toBeDefined();
			const line = String(error.mock.calls[0]?.[0]);
			expect(line).not.toContain(synthetic);
			expect(line).not.toContain(payload);
		} finally {
			error.mockRestore();
		}
	});
});

describe("announceVerdict", () => {
	it("omits short opaque bearer and connection-string material from ::error:: lines", () => {
		const opaque = randomBytes(16).toString("hex");
		const basic = Buffer.from(`svc:${opaque}`).toString("base64");
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			for (const message of [
				`Bearer ${opaque}`,
				`Authorization: Basic ${basic}`,
				`postgres://u:${opaque}@db.local:5432/x`,
				`secret=sk_${opaque}`,
				`bot xoxb-${opaque}`,
			]) {
				announceVerdict(
					"oci",
					"candidate",
					"f",
					{ outcome: "blocked", codes: ["realize-failed"], message },
					{},
				);
			}
			for (const call of error.mock.calls) {
				const line = String(call[0]);
				expect(line).not.toContain(opaque);
				expect(line).not.toMatch(/Bearer\s+\S+/u);
			}
		} finally {
			error.mockRestore();
		}
	});

	it("keeps resolver codes and structured pages detail on blocked announce lines", () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const structured = releaseFreightStructuredFromFields({
				credentialRef: "github-app://Hobo-Labs/HoBo",
				requestedScope: "cd-realize:hobo-release/pages-candidate",
				detailKind: "github-permission-missing",
			});
			const message = formatReleaseFreightBlockedReason(
				"RESOLVER_PROVIDER_REJECTED",
				structured,
			);
			announceVerdict(
				"pages",
				"candidate",
				"sha256:16c0e556b941adea70a6f24569e8059c79dff6098acd780b2369ce1c32804bb4",
				{
					outcome: "blocked",
					codes: ["RESOLVER_PROVIDER_REJECTED"],
					message,
				},
				{},
			);
			const line = String(error.mock.calls.at(-1)?.[0] ?? "");
			expect(line).toContain("blocked (RESOLVER_PROVIDER_REJECTED)");
			expect(line).toContain("pages-reason=github-permission-missing");
			expect(line).not.toContain("blocked (none)");
		} finally {
			error.mockRestore();
		}
	});

	it("recovers resolver code when verdict codes were sanitized empty", () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			announceVerdict(
				"pages",
				"candidate",
				"f",
				{
					outcome: "blocked",
					codes: [],
					message: "RESOLVER_PROVIDER_REJECTED",
				},
				{},
			);
			const line = String(error.mock.calls[0]?.[0] ?? "");
			expect(line).toContain("RESOLVER_PROVIDER_REJECTED");
			expect(line).not.toContain("(none)");
		} finally {
			error.mockRestore();
		}
	});

	it("redacts raw promotion-refused and drive-error text in error lines", () => {
		const payload = randomBytes(14).toString("base64url");
		const synthetic = `eyJhbGciOiJIUzI1NiJ9.${payload}.${randomBytes(22).toString("base64url")}`;
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			announceVerdict(
				"pages",
				"candidate",
				"f",
				{
					outcome: "blocked",
					codes: ["release-promotion-refused"],
					message: `promotion refused bearer ${synthetic}`,
				},
				{},
			);
			announceVerdict(
				"pages",
				"candidate",
				"f",
				{
					outcome: "blocked",
					codes: [RELEASE_PROMOTION_TIMEOUT],
					message: `wall expired with ghp_${"a".repeat(36)}`,
				},
				{},
			);
			for (const call of error.mock.calls) {
				const line = String(call[0]);
				expect(line).not.toContain(synthetic);
				expect(line).not.toContain(payload);
				expect(line).not.toMatch(/ghp_[A-Za-z0-9]+/u);
			}
		} finally {
			error.mockRestore();
		}
	});

	it("allows only a qualified verdict, for every family", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const blocked = {
			outcome: "blocked" as const,
			codes: ["npm-provenance-bundle-missing"],
			message: "no Sigstore bundle",
		};
		const qualified = { outcome: "qualified" as const, codes: [], message: "" };
		try {
			for (const family of ["npm", "oci", "pages"] as const) {
				expect(announceVerdict(family, "candidate", "f", blocked, {})).toBe(
					false,
				);
				expect(announceVerdict(family, "candidate", "f", qualified, {})).toBe(
					true,
				);
			}
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
	});
});

describe("Pages wall budget", () => {
	it("defaults to 20 minutes, covers the full drive, and clamps the environment to that maximum", () => {
		expect(RELEASE_PAGES_WALL_BUDGET_MS_DEFAULT).toBe(20 * 60_000);
		expect(RELEASE_PAGES_WALL_BUDGET_MS_DEFAULT).toBeGreaterThan(
			PAGES_RELEASE_VERIFICATION_PROGRESS_MS +
				PAGES_RELEASE_VERIFICATION_WINDOW_MS,
		);
		expect(releasePagesWallBudgetMs({})).toBe(
			RELEASE_PAGES_WALL_BUDGET_MS_DEFAULT,
		);
		expect(
			releasePagesWallBudgetMs({
				HOBO_RELEASE_PAGES_WALL_BUDGET_MS: "36000000",
			}),
		).toBe(RELEASE_PAGES_WALL_BUDGET_MS_DEFAULT);
		expect(
			releasePagesWallBudgetMs({ HOBO_RELEASE_PAGES_WALL_BUDGET_MS: "60000" }),
		).toBe(60_000);
		for (const invalid of ["", "soon", "-1", "0"])
			expect(
				releasePagesWallBudgetMs({
					HOBO_RELEASE_PAGES_WALL_BUDGET_MS: invalid,
				}),
			).toBe(RELEASE_PAGES_WALL_BUDGET_MS_DEFAULT);
		expect(
			startReleasePagesWall(
				{ HOBO_RELEASE_PAGES_WALL_BUDGET_MS: "60000" },
				() => 1_000,
			),
		).toEqual({ deadlineAt: 61_000 });
	});

	it("returns finished work and passes a work failure through untouched", async () => {
		await expect(
			awaitReleasePagesWall("record", async () => "recorded", undefined),
		).resolves.toBe("recorded");
		await expect(
			awaitReleasePagesWall(
				"record",
				async () => {
					throw new Error("freight refused");
				},
				{ deadlineAt: Date.now() + 60_000 },
			),
		).rejects.toThrow("freight refused");
	});

	it("never starts work past the deadline", async () => {
		let started = false;
		await expect(
			awaitReleasePagesWall(
				"record",
				async () => {
					started = true;
					return "recorded";
				},
				{ deadlineAt: Date.now() - 1 },
			),
		).rejects.toThrow(new RegExp(`${RELEASE_PROMOTION_TIMEOUT}: record`));
		expect(started).toBe(false);
	});

	it("rejects a hung call as a typed release-promotion-timeout", async () => {
		const wall = { deadlineAt: Date.now() + 20 };
		const hung = () => new Promise<never>(() => {});
		await expect(
			awaitReleasePagesWall("drive-stable", hung, wall),
		).rejects.toMatchObject({
			name: "ReleasePromotionWallError",
			phase: "drive-stable",
		});
		await expect(
			awaitReleasePagesWall("drive-stable", hung, wall),
		).rejects.toThrow(new RegExp(`${RELEASE_PROMOTION_TIMEOUT}: drive-stable`));
	});

	it("turns a hung Pages drive into a release-promotion-timeout verdict", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const home = mkdtempSync(join(tmpdir(), "hobo-pages-wall-"));
		try {
			const cd: ReleaseCd = {
				home,
				run: async () => ({
					ok: true,
					data: {
						promotion: {
							promotionId: "promo-pages-1",
							state: "PROMOTION_STATE_ROLLING_OUT",
						},
					},
				}),
				drive: async () => new Promise<ReleaseDriveState>(() => {}),
				store: async () => {
					throw new Error("unused");
				},
				declaration: async () => {
					throw new Error("unused");
				},
				close: async () => {},
			};
			const verdict = await promoteReleaseFreight(cd, {
				family: "pages",
				channel: "candidate",
				freightId: "freight-pages-1",
				drive: { passes: 5, intervalMs: 10 },
				wall: { deadlineAt: Date.now() + 40 },
			});
			expect(verdict).toMatchObject({
				outcome: "blocked",
				codes: [RELEASE_PROMOTION_TIMEOUT],
				promotionId: "promo-pages-1",
			});
			expect(verdict.message).toContain("drive-candidate");
			expect(
				error.mock.calls.some((call) =>
					String(call[0]).startsWith(
						"release-pages: promoting freight-pages-1",
					),
				),
			).toBe(true);
		} finally {
			error.mockRestore();
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("transient realizer blocks", () => {
	const blocked = (code: string): ReleaseDriveState => ({
		state: "PROMOTION_STATE_VERIFYING",
		reasons: [],
		observed: "RECONCILE_STATUS_BLOCKED",
		observedReasons: [{ code, message: "GitHub read failed in transport" }],
	});
	const promoted: ReleaseDriveState = {
		state: "PROMOTION_STATE_PROMOTED",
		reasons: [],
	};
	const drivenBy = (states: readonly ReleaseDriveState[]) => {
		let calls = 0;
		const cd: ReleaseCd = {
			home: mkdtempSync(join(tmpdir(), "hobo-release-retry-")),
			run: async () => ({
				ok: true,
				data: {
					promotion: {
						promotionId: "promo-1",
						state: "PROMOTION_STATE_ROLLING_OUT",
					},
				},
			}),
			drive: async () => {
				const at = states[Math.min(calls, states.length - 1)];
				calls += 1;
				if (!at) throw new Error("no state");
				return at;
			},
			store: async () => {
				throw new Error("unused");
			},
			declaration: async () => {
				throw new Error("unused");
			},
			close: async () => {},
		};
		return { cd, calls: () => calls };
	};

	it("counts only a non-terminal provider rejection as retryable", () => {
		expect(isRetryableReleaseBlock(blocked("RESOLVER_PROVIDER_REJECTED"))).toBe(
			true,
		);
		expect(
			isRetryableReleaseBlock(blocked("RESOLVER_CREDENTIAL_MISSING")),
		).toBe(false);
		expect(isRetryableReleaseBlock(blocked("reconcile-cancelled"))).toBe(true);
		expect(
			isRetryableReleaseBlock({
				...blocked("RESOLVER_PROVIDER_REJECTED"),
				state: "PROMOTION_STATE_FAILED",
			}),
		).toBe(false);
		expect(
			isRetryableReleaseBlock({
				...blocked("RESOLVER_PROVIDER_REJECTED"),
				observedReasons: [],
			}),
		).toBe(false);
		expect(isRetryableReleaseBlock(promoted)).toBe(false);
	});

	it("reconciles again through a short provider rejection and qualifies", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { cd, calls } = drivenBy([
			blocked("RESOLVER_PROVIDER_REJECTED"),
			blocked("RESOLVER_PROVIDER_REJECTED"),
			promoted,
		]);
		try {
			const verdict = await promoteReleaseFreight(cd, {
				family: "pages",
				channel: "candidate",
				freightId: "freight-1",
				drive: { passes: 20, intervalMs: 1 },
			});
			expect(verdict.outcome).toBe("qualified");
			expect(calls()).toBe(3);
			expect(
				error.mock.calls.some((call) =>
					String(call[0]).includes("reconciling again (2/"),
				),
			).toBe(true);
		} finally {
			error.mockRestore();
			rmSync(cd.home, { recursive: true, force: true });
		}
	});

	it("names the registry failure behind a provider rejection it reconciles again", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { cd } = drivenBy([
			{
				...blocked("RESOLVER_PROVIDER_REJECTED"),
				observedReasons: [
					{
						code: "RESOLVER_PROVIDER_REJECTED",
						message: "upload blob answered HTTP 502",
					},
				],
			},
			promoted,
		]);
		try {
			await promoteReleaseFreight(cd, {
				family: "oci",
				channel: "candidate",
				freightId: "freight-1",
				drive: { passes: 20, intervalMs: 1 },
			});
			expect(
				error.mock.calls.some((call) =>
					String(call[0]).includes(
						"reconcile blocked (RESOLVER_PROVIDER_REJECTED: oci operation=upload blob http=502), reconciling again (1/",
					),
				),
			).toBe(true);
		} finally {
			error.mockRestore();
			rmSync(cd.home, { recursive: true, force: true });
		}
	});

	it("blocks once the provider rejection persists", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { cd, calls } = drivenBy([blocked("RESOLVER_PROVIDER_REJECTED")]);
		try {
			const verdict = await promoteReleaseFreight(cd, {
				family: "pages",
				channel: "candidate",
				freightId: "freight-1",
				drive: { passes: 20, intervalMs: 1 },
			});
			expect(verdict).toMatchObject({
				outcome: "blocked",
				codes: ["RESOLVER_PROVIDER_REJECTED"],
			});
			expect(calls()).toBe(RELEASE_RETRYABLE_BLOCK_PASSES);
		} finally {
			error.mockRestore();
			rmSync(cd.home, { recursive: true, force: true });
		}
	});

	it("blocks at once on a refusal that another reconcile cannot fix", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { cd, calls } = drivenBy([blocked("RESOLVER_CREDENTIAL_MISSING")]);
		try {
			const verdict = await promoteReleaseFreight(cd, {
				family: "pages",
				channel: "candidate",
				freightId: "freight-1",
				drive: { passes: 20, intervalMs: 1 },
			});
			expect(verdict).toMatchObject({
				outcome: "blocked",
				codes: ["RESOLVER_CREDENTIAL_MISSING"],
			});
			expect(calls()).toBe(1);
		} finally {
			error.mockRestore();
			rmSync(cd.home, { recursive: true, force: true });
		}
	});
});

describe("siteTree", () => {
	it("is the hobo.static-site-tree/v1 index, deterministic, and moves when any published byte moves", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-site-index-"));
		mkdirSync(join(dir, "media"));
		writeFileSync(join(dir, "index.html"), "<h1>HoBo</h1>");
		writeFileSync(join(dir, "media", "bo.png"), "png");
		const first = siteTree(dir);
		expect(siteTree(dir).digest).toBe(first.digest);
		const index = JSON.parse(new TextDecoder().decode(first.index));
		expect(index.contract).toBe("hobo.static-site-tree/v1");
		expect(index.files.map((f: { path: string }) => f.path)).toEqual([
			"index.html",
			"media/bo.png",
		]);
		writeFileSync(join(dir, "media", "bo.png"), "png2");
		expect(siteTree(dir).digest).not.toBe(first.digest);
	});

	it("leaves a staging clone's .git out of the published tree", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-site-index-"));
		writeFileSync(join(dir, "index.html"), "<h1>HoBo</h1>");
		const before = siteTree(dir).digest;
		mkdirSync(join(dir, ".git"));
		writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/gh-pages");
		expect(siteTree(dir).digest).toBe(before);
	});
});

describe("release-hobo.yml publishes through the release Camps' realizers", () => {
	const workflow = readFileSync(
		join(import.meta.dirname, "..", "..", ".github/workflows/release-hobo.yml"),
		"utf8",
	);
	function job(name: string): string {
		const start = workflow.indexOf(`\n  ${name}:\n`);
		expect(start, name).toBeGreaterThanOrEqual(0);
		const rest = workflow.slice(start + 1);
		const next = rest.slice(1).search(/\n {2}[a-z][a-z0-9-]+:\n/u);
		return next === -1 ? rest : rest.slice(0, next + 1);
	}
	function relayed(name: string): string {
		const block = job(name);
		expect(block).toContain(`    needs: [relay-${name}, `);
		expect(block).toContain(
			`    if: \${{ !cancelled() && needs.relay-${name}.result == 'success' }}\n`,
		);
		expect(block).toContain(
			`    runs-on: \${{ needs.relay-${name}.outputs.runner }}\n`,
		);
		return job(`relay-${name}`);
	}
	const githubHosted =
		/\n {4}with:\n(?: {6}#[^\n]*\n)? {6}github: ubuntu-latest\n/u;
	const dashboardLinux = /\n {4}with:\n {6}os: linux\n/u;
	const before = (block: string, first: string, second: string) => {
		const a = block.indexOf(first);
		const b = block.indexOf(second);
		expect(a, first).toBeGreaterThanOrEqual(0);
		expect(b, second).toBeGreaterThan(a);
	};

	it("records GHCR digests as Freight in the push step and keeps the journal", () => {
		const block = job("release-publish");
		expect(block).toMatch(
			/HOBO_RELEASE_CD_HOME: \$\{\{ runner\.temp \}\}\/hobo-release-cd\/oci/u,
		);
		before(
			block,
			"release-freight-cli.mts restore",
			"push-release-ghcr-images.mts",
		);
		// One image per leg, so one journal per image; promote-stable reads them all.
		expect(block).toContain(
			"name: hobo-release-freight-oci-${{ matrix.image_id }}",
		);
		for (const name of ["release-tag", "release-github"])
			expect(job(name)).toContain("pattern: hobo-release-freight-oci-*");
	});

	it("records npm tarballs before npm publish", () => {
		const block = job("release-npm");
		expect(block).toMatch(
			/HOBO_RELEASE_CD_HOME: \$\{\{ runner\.temp \}\}\/hobo-release-cd\/npm/u,
		);
		before(block, "release-freight-cli.mts restore", "publish-npm-sdk.mts");
	});

	// Every release job that runs `hobo deploy` used to build @hobo/hobo itself,
	// which ran each one past the 20-minute job limit. One job builds it; the
	// others restore that build, bound to its digest and revision.
	const consumers = {
		"release-publish": "push-release-ghcr-images.mts",
		"release-publish-cli": "push-release-ghcr-images.mts",
		"release-npm": "publish-npm-sdk.mts",
		"release-tag": "promote-stable",
		"release-github": "promote-stable",
	} as const;

	it("builds the hobo CLI once, with read-only permissions, and publishes its digest", () => {
		const block = job("release-hobo-cli");
		before(
			block,
			"scripts/ci/build-release-cli.mts",
			"release-freight-cli.mts pack",
		);
		before(block, "release-freight-cli.mts pack", "name: hobo-release-cli");
		expect(block).toContain("digest: ${{ steps.pack.outputs.digest }}");
		expect(block).toMatch(/permissions:\n\s+contents: read\n\s+steps:/u);
		expect(block).not.toMatch(/id-token|packages: write|secrets\./u);
	});

	it("builds the hobo CLI on the dashboard linux relay and publishes npm on GitHub-hosted OIDC", () => {
		const block = job("release-hobo-cli");
		expect(relayed("release-hobo-cli")).toMatch(dashboardLinux);
		expect(relayed("release-npm")).toMatch(githubHosted);
		expect(block).toContain("uses: $/.github/actions/ci-runner-preflight");
	});

	it("builds the hobo CLI only for a run that publishes or promotes", () => {
		expect(job("release-hobo-cli")).toContain(
			"needs: [relay-release-hobo-cli, route, release-main-train-gate]",
		);
		const block = relayed("release-hobo-cli");
		expect(block).toContain("needs: [route, release-main-train-gate]");
		expect(block).toContain("needs.route.result == 'success'");
		expect(block).toContain(
			"needs.release-main-train-gate.outputs.run == 'true'",
		);
		expect(block).not.toMatch(/workflow_run\.conclusion == 'success'/u);
	});

	const repoRoot = join(import.meta.dirname, "..", "..");
	const laneScript = (id: string) =>
		readFileSync(join(repoRoot, "scripts/ci/lanes", `${id}.sh`), "utf8");
	const lane = (id: string) => {
		const found = loadLanes(join(repoRoot, "scripts/ci/lanes")).find(
			(candidate) => candidate.id === id,
		);
		expect(found, id).toBeDefined();
		if (!found) throw new Error(`missing lane ${id}`);
		return found;
	};
	it("checks every manifest image at the release revision before publication", () => {
		const matrixJob = job("release-oci-build-tag");
		const matrix = /image_id: \[([^\]]+)\]/u
			.exec(matrixJob)?.[1]
			?.split(", ")
			.map((id) => id.trim());
		expect(matrix).toBeDefined();
		expect([...(matrix ?? []), "hobo-cli", "hobo-mcp"].sort()).toEqual(
			loadReleaseOciManifest(repoRoot)
				.images.map(({ id }) => id)
				.sort(),
		);
		for (const [producer, inspect, id, publisher] of [
			[
				"release-oci-build-tag",
				"pnpm exec vitest run scripts/test/release-oci-image-contract.test.ts",
				"${{ matrix.image_id }}",
				"release-publish",
			],
			[
				"release-oci-build-cli",
				"pnpm exec vitest run scripts/test/release-oci-image-contract.test.ts",
				"hobo-cli",
				"release-publish-cli",
			],
			[
				"release-oci-build-cli",
				"verify-release-oci-image.mts hobo-mcp",
				"hobo-mcp",
				"release-publish-cli",
			],
		] as const) {
			const block = job(producer);
			expect(block).toContain(
				"HOBO_RELEASE_REVISION: ${{ env.HOBO_RELEASE_CHECKOUT_REF }}",
			);
			if (id !== "hobo-mcp")
				expect(block).toContain(
					`HOBO_RELEASE_OCI_CONTRACT=live HOBO_RELEASE_OCI_IMAGE_ID=${id}`,
				);
			before(
				block,
				`build-release-oci-image.mts ${id} --keep-candidate`,
				inspect,
			);
			before(block, inspect, `release-oci-handoff.mts ${id}`);
			before(
				block,
				`release-oci-handoff.mts ${id}`,
				"Upload verified OCI layout",
			);
			expect(relayed(publisher)).toContain(
				`needs.${producer}.result == 'success'`,
			);
		}
	});
	it("offers the offline realize proof on demand without a publication dependency", () => {
		const contract = laneScript("release-contract");
		expect(contract).not.toContain("release-freight-realize.test.ts");
		expect(workflow).not.toMatch(/\n {2}release-realize:\n/u);
		const realize = laneScript("release-realize");
		before(
			realize,
			"build-workspace.mts --filter @hobo/cli --verify-generated",
			"release-freight-realize.test.ts",
		);
		before(realize, "--filter=@hobo/cli...", "release-freight-realize.test.ts");
		expect(realize).toContain("HOBO_RELEASE_REALIZE_REQUIRED=1 ");
		const entry = lane("release-realize");
		expect(entry.events).toEqual(["workflow_dispatch"]);
		expect(entry.jobs ?? []).toEqual([]);
		expect(entry.paths).toEqual(loadReleasePathFilters(repoRoot));
		expect(entry.turbo).toBe(true);
	});

	it("leaves the static contract tests to the scripts lane, which owns them", () => {
		const script = laneScript("release-contract");
		for (const test of RELEASE_CONTRACT_TESTS)
			expect(script).not.toContain(test);
		expect(script).not.toContain("pnpm exec turbo run build");
	});

	it("keeps release Freight CLI fixtures available locally", () => {
		expect(
			isManualVerificationTest("scripts/test/release-freight-cli.test.ts"),
		).toBe(true);
		expect(RELEASE_CONTRACT_TESTS).toContain(
			"scripts/test/release-freight-cli.test.ts",
		);
		expect(loadReleasePathFilters(repoRoot)).toContain(
			"scripts/test/release-freight-cli.test.ts",
		);
		expect(lane("release-contract").events).toEqual(
			expect.arrayContaining(["pull_request", "merge_group"]),
		);
	});

	for (const [name, deploy] of Object.entries(consumers))
		it(`${name} restores that build instead of building the CLI`, () => {
			const block = job(name);
			expect(block).not.toContain("--filter=@hobo/cli...");
			expect(block).toMatch(/needs: \[[^\]]*\brelease-hobo-cli\b[^\]]*\]/u);
			const relay = relayed(name);
			expect(relay).toMatch(/needs: \[[^\]]*\brelease-hobo-cli\b[^\]]*\]/u);
			expect(relay).toContain("needs.release-hobo-cli.result == 'success'");
			expect(block).toContain(
				"HOBO_RELEASE_CLI_DIGEST: ${{ needs.release-hobo-cli.outputs.digest }}",
			);
			before(
				block,
				"name: hobo-release-cli",
				"release-freight-cli.mts restore",
			);
			before(block, "release-freight-cli.mts restore", deploy);
		});

	it("publishes npm and GHCR only through hobo deploy promote: no npm publish, no docker push", () => {
		expect(job("release-npm")).not.toMatch(/--provenance|npmPublishArgs/u);
		expect(job("release-publish")).not.toMatch(/docker push/u);
		const npm = readFileSync(
			join(import.meta.dirname, "..", "release", "publish-npm-sdk.mts"),
			"utf8",
		);
		expect(npm).not.toMatch(/"publish"|npmPublishArgs|--provenance/u);
		const oci = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"release",
				"push-release-ghcr-images.mts",
			),
			"utf8",
		);
		expect(oci).not.toMatch(/"push"|runDockerPushWithRetry/u);
	});

	it("routes OCI image builds through the route job", () => {
		for (const name of [
			"release-oci-build-tag",
			"release-oci-build-cli",
			"release-qualify",
		] as const) {
			expect(job(name)).toMatch(/needs: \[[^\]]*\broute\b[^\]]*\]/u);
			expect(relayed(name)).toMatch(/needs: \[[^\]]*\broute\b[^\]]*\]/u);
		}
		for (const name of [
			"release-oci-build-tag",
			"release-oci-build-cli",
			"release-qualify",
			"release-github",
		] as const) {
			expect(relayed(name)).toMatch(dashboardLinux);
			expect(job(name)).not.toContain("hobo-trunk");
		}
		for (const name of [
			"release-publish",
			"release-publish-cli",
			"release-service-images",
			"release-tag",
		] as const) {
			expect(relayed(name)).toMatch(githubHosted);
			expect(job(name)).not.toContain("hobo-trunk");
		}
	});

	it("promotes to stable before the signed tag and the GitHub Release", () => {
		before(job("release-tag"), "promote-stable", "push-release-git-tag.mts");
		before(
			job("release-tag"),
			"promote-stable",
			"create-github-release.mts --tag",
		);
		before(
			job("release-github"),
			"promote-stable",
			"create-github-release.mts --tag",
		);
	});

	it("keeps the release permissions and OIDC flow unchanged", () => {
		expect(job("release-npm")).toMatch(/id-token:\s*write/u);
		expect(job("release-publish")).toMatch(/packages:\s*write/u);
		expect(job("release-tag")).toMatch(/permissions:\n\s+contents: write\n/u);
		expect(workflow).not.toMatch(/secrets\.HOBO_RELEASE_CD/u);
	});

	it("lets the tag and Release jobs read the private GHCR images they re-observe", () => {
		for (const name of ["release-tag", "release-github"]) {
			expect(job(name)).toMatch(
				/permissions:\n(?:\s+[a-z-]+: \w+\n)*?\s+packages: read\n/u,
			);
			expect(job(name)).not.toMatch(/packages: write/u);
		}
	});
});

describe("cd-site promotes an attested Pages candidate through Freight", () => {
	const workflow = readFileSync(
		join(import.meta.dirname, "../../.github/workflows/cd-site.yml"),
		"utf8",
	);
	const scheduled = readFileSync(
		join(import.meta.dirname, "../../apps/site/ci/scheduled.mts"),
		"utf8",
	);
	const candidate = workflow.slice(
		workflow.indexOf("\n  candidate:"),
		workflow.indexOf("\n  publish:"),
	);
	const publish = workflow.slice(workflow.indexOf("\n  publish:"));

	it("passes the exact verified candidate to the only job that can publish", () => {
		expect(candidate).toContain(
			"runs-on: ${{ needs.relay-candidate.outputs.runner }}",
		);
		expect(
			workflow.slice(
				workflow.indexOf("\n  relay-candidate:"),
				workflow.indexOf("\n  candidate:"),
			),
		).toContain("github: ubuntu-latest");
		expect(candidate).not.toMatch(/contents: write|pages: write|environment:/u);
		expect(candidate).toMatch(
			/pages:candidate[\s\S]*?subject-path:.*candidate\/manifest\.json[\s\S]*?id: upload/u,
		);
		expect(candidate).toContain("include-hidden-files: true");
		expect(publish).toContain(
			"runs-on: ${{ needs.relay-publish.outputs.runner }}",
		);
		expect(
			workflow.slice(
				workflow.indexOf("\n  relay-publish:"),
				workflow.indexOf("\n  publish:"),
			),
		).toContain("github: ubuntu-latest");
		expect(publish).toContain("environment: github-pages");
		expect(publish).toContain(
			"artifact-ids: ${{ needs.candidate.outputs.artifact-id }}",
		);
		expect(publish).toMatch(
			/permissions:\n\s+contents: write\n\s+pages: write\n\s+id-token: write\n/u,
		);
		expect(publish).toContain("GITHUB_TOKEN: ${{ github.token }}");
		expect(publish).not.toMatch(
			/peaceiris\/actions-gh-pages|git push|secrets\.GITHUB_TOKEN/u,
		);
		expect(scheduled).toMatch(
			/"attestation",\s*"verify"[\s\S]*?"--source-digest",\s*revision[\s\S]*?restoreCliBundle\(\{[\s\S]*?siteTree\(dist\)\.digest !== sealed\.site[\s\S]*?await qualifySiteCandidate/u,
		);
	});

	it("bounds both promotion walls within the publish step", () => {
		const wallMs = releasePagesWallBudgetMs({
			HOBO_RELEASE_PAGES_WALL_BUDGET_MS: "1080000",
		});
		expect(2 * wallMs).toBeLessThan(38 * 60_000);
		expect(publish).toContain("    timeout-minutes: 45");
		expect(publish).toContain("        timeout-minutes: 38");
		expect(publish).toContain('HOBO_RELEASE_PAGES_WALL_BUDGET_MS: "1080000"');
	});
});
