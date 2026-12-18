import { generateKeyPairSync, sign } from "node:crypto";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { planIdentity } from "@hobo/cd-core/promotion";
import { beforeEach, describe, expect, it } from "vitest";
import type { ManagedRelease } from "../src/_generated/cue/controller/types.js";
import { desktopTarget } from "../src/cd-desktop.js";
import { nativeConfigurationDigest } from "../src/cd-native-release-bindings.js";
import { playVersionTarget } from "../src/cd-play-version-adoption.js";
import { openProductionController } from "../src/cd-production-controller.js";
import { orderedReleaseInputs } from "../src/cd-release-graph.js";
import { OwnerCredentialUnavailable } from "../src/owner-store-session.js";
import {
	type PreparedReview,
	prepareReview,
} from "./support/cd-controller-review.js";
import { configuration } from "./support/cd-production-controller.js";

const hash = (s: string) => sha256Digest(Buffer.from(s));
const tenant = "local";
const register = "owner://HOBO_CD_RELEASE_CONTROLLER";
it("distinguishes an unconfigured writer from inaccessible or malformed authority", async () => {
	expect(
		await openProductionController("", tenant, {
			async resolve(ref) {
				throw new OwnerCredentialUnavailable(ref, "not-in-store");
			},
		}),
	).toBeUndefined();
	await expect(
		openProductionController("", tenant, {
			async resolve(ref) {
				throw new OwnerCredentialUnavailable(ref, "no-session");
			},
		}),
	).rejects.toThrow("Release authority unavailable");
	for (const value of [
		{ v: 1, tenant: "foreign" },
		{ tenant, v: 1, active: { credentialRef: "owner://" } },
		{ v: 1, tenant, unexpected: true },
	])
		await expect(
			openProductionController("", tenant, {
				async resolve() {
					return { token: JSON.stringify(value) };
				},
			}),
		).rejects.toThrow("Release authority unavailable");
});

describe("single-target production review", () => {
	let reviewed: PreparedReview;
	let first: Awaited<ReturnType<PreparedReview["dispatchFirst"]>>;
	beforeEach(async (context) => {
		reviewed = await prepareReview(false, context);
	});
	beforeEach(async function enableCohort() {
		await reviewed.enableFirst();
	});
	beforeEach(async function dispatchApprovedRelease() {
		first = await reviewed.dispatchFirst();
	});
	it("pins a real adopted release, persists independent review and denies stale authorization or missing cohort approval", async () => {
		await reviewed.replayFirst(first);
		await reviewed.assertStale();
	});
});

function order([first, ...rest]: ManagedRelease[]) {
	if (!first) throw new Error("Missing review steps");
	return orderedReleaseInputs({ tenant, v: 1, steps: [first, ...rest] });
}
it("validates exact membership, required assignments, target identity and predecessor order", () => {
	const primary = configuration(hash("release"), hash("source"), 1);
	const secondary = structuredClone(primary);
	secondary.stepId = "android";
	secondary.target.provider = "google-play";
	secondary.credentialRef = "owner://SECOND";
	secondary.memberKey = "mobile";
	secondary.dependsOn = [primary.stepId];

	expect(order([primary, secondary])).toEqual([primary, secondary]);
	expect(() =>
		orderedReleaseInputs({ tenant, v: 1, active: primary, steps: [secondary] }),
	).toThrow();
	for (const graph of [
		[secondary, primary],
		[primary, { ...secondary, dependsOn: ["unknown"] }],
		[primary, { ...secondary, releaseId: hash("other") }],
		[primary, { ...secondary, originHold: hash("old") }],
		[primary, { ...secondary, target: primary.target }],
		[primary, { ...secondary, credentialRef: primary.credentialRef }],
		[primary, { ...secondary, generation: 2 }],
		[
			{ ...primary, required: false },
			{ ...secondary, required: false },
		],
	])
		expect(() => order(graph)).toThrow();
});
it("requires an ordered, fully reviewed 5, 25 and 100 percent canary lane", () => {
	const r = configuration(hash("release"), hash("source"), 1);
	r.target.provider = "cloudflare";
	r.stateVersion = "00000000-0000-0000-0000-000000000001";

	const a: ManagedRelease = { ...r, stepId: "five", canaryPercent: 5 };
	const b: ManagedRelease = {
		...r,
		stepId: "quarter",
		canaryPercent: 25,
		stateVersion: "receipt/five",
		dependsOn: ["five"],
	};
	const c: ManagedRelease = {
		...r,
		stepId: "full",
		canaryPercent: 100,
		stateVersion: "receipt/quarter",
		dependsOn: ["quarter"],
	};
	expect(order([a, b, c])).toEqual([a, b, c]);
	for (const rows of [
		[a, b],
		[a, c, b],
		[{ ...a, stateVersion: "receipt/made-up" }, b, c],
		[a, b, { ...c, stateVersion: "receipt/five" }],
		[a, b, { ...c, stateVersion: "fake" }],
		[a, b, c, { ...r, stepId: "other" }],
		[a, b, { ...c, memberKey: "other" }],
		[a, { ...b, dependsOn: [] }, c],
		[a, b, { ...c, revision: "different" }],
	])
		expect(() => order(rows)).toThrow();
});
async function configured(active: ManagedRelease) {
	return openProductionController("", tenant, {
		async resolve(ref) {
			if (ref !== register) throw new Error("Unexpected request");
			return { token: JSON.stringify({ v: 1, tenant, active }) };
		},
	});
}
it.each(["netlify", "vercel"] as const)(
	"opens a production %s restore only for a distinct pair of operation identities",
	async (provider) => {
		const active = configuration(hash("release"), hash("source"), 1);
		active.target.provider = provider;
		active.target.environment = "production";
		active.target.resourceId =
			provider === "vercel" ? "shop.example" : "https://checkout.netlify.app";
		active.predecessorId = active.stateVersion = "dpl_live";
		active.revision = "dpl_prior";
		if (provider === "netlify") active.deployId = active.revision;
		const priorOperationId = hash("prior");
		const currentOperationId = hash("current");
		active.selectionJson = JSON.stringify({
			priorOperationId,
			currentOperationId,
		});
		expect((await configured(active))?.runtime.hostedRelease).toBeDefined();
		for (const invalid of [
			{ priorOperationId },
			{ priorOperationId, currentOperationId: priorOperationId },
			{ priorOperationId, currentOperationId, override: true },
		]) {
			await expect(
				configured({ ...active, selectionJson: JSON.stringify(invalid) }),
			).rejects.toThrow();
		}
		await expect(
			configured({ ...active, stateVersion: "dpl_moved" }),
		).rejects.toThrow();
		await expect(
			configured({
				...active,
				target: { ...active.target, environment: "candidate" },
			}),
		).rejects.toThrow();
	},
);
it("enrolls immutable Worker allocations and refuses a mismatched version reference", async () => {
	const c = configuration(hash("release"), hash("source"), 1);
	c.target = {
		...c.target,
		provider: "cloudflare",
		environment: "production",
		resourceId: "shop",
		project: "shop",
		account: "a".repeat(32),
	};
	c.revision = "00000000-0000-0000-0000-000000000002";
	c.predecessorId = "00000000-0000-0000-0000-000000000001";
	const shared = { bindingsDigest: hash("bindings"), etag: "expected" };
	c.worker = {
		previous: {
			...shared,
			versionId: c.predecessorId,
			moduleDigest: hash("old"),
		},
		candidate: { ...shared, versionId: c.revision, moduleDigest: hash("new") },
	};
	expect((await configured(c))?.runtime.hostedRelease).toBeDefined();
	c.worker.candidate.versionId = c.predecessorId;
	await expect(configured(c)).rejects.toThrow();
});

it("scopes published Lambda credentials to one camp and refuses architecture drift", async () => {
	const c = configuration(hash("release"), hash("source"), 1);
	c.target = {
		...c.target,
		provider: "aws-lambda",
		environment: "production",
		resourceId: "shop",
		project: "us-east-1",
		account: "123456789012",
	};
	c.revision = "7";
	c.os = "linux";
	c.arch = "arm64";
	c.lambda = {
		alias: "live",
		architecture: "arm64",
		runtime: "nodejs22.x",
		handler: "index.handler",
		memoryMb: 512,
		timeoutSeconds: 30,
		reservedConcurrency: 1,
		digest: hash("zip"),
		executionRoleArn: "arn:aws:iam::123456789012:role/runtime",
		ownershipRef: hash("owner"),
	};
	expect(await configured(c)).toMatchObject({
		awsCredentialRef: c.credentialRef,
		awsCredentialScope: "cd-realize:west",
	});
	c.arch = "x64";
	await expect(configured(c)).rejects.toThrow();
});
it.each(["google-play", "desktop"] as const)(
	"requires separately signed scope and payload for %s",
	async (provider) => {
		const now = Date.now();
		const c = configuration(hash("release"), hash("source"), now);
		const key = generateKeyPairSync("ed25519");
		const publicKeyPem = key.publicKey
			.export({ format: "pem", type: "spki" })
			.toString();
		const credentialRef =
			provider === "desktop" ? "owner://FEED" : "owner://PLAY";
		c.credentialRef = credentialRef;
		const payload = hash("package");
		const platformSigner = hash("uploader");
		const native =
			provider === "google-play"
				? playVersionTarget.parse({
						type: "google-play",
						credentialRef,
						account: "123",
						packageName: "com.example.shop",
						track: "internal",
						versionCode: 10,
						variant: "aab",
						formFactor: "phone",
						appSigningCertificate: hash("signer"),
						uploadCertificate: platformSigner,
						payload,
						editId: "reviewed",
						allowUpload: false,
						expectedTrack: { track: "internal", releases: [] },
					})
				: desktopTarget.parse({
						type: "desktop-feed",
						credentialRef,
						root: "/var/empty/feed",
						sequence: 1,
						publicKeyPem,
						policy: {
							platformSigner,
							channel: "internal",
							stateRoot: "/var/empty/state",
							rootExpiresAt: c.expiresAt + 5000,
							expiresAt: c.expiresAt,
							operationId: "one",
							expectedSequence: 0,
						},
					});
		c.os = provider === "desktop" ? "linux" : "android";
		c.revision = "10";
		c.target = {
			...c.target,
			provider,
			account: "123",
			project: "com.example.shop",
			resourceId: "internal",
		};
		c.selectionJson = JSON.stringify(native);
		const proof = {
			tenant,
			releaseId: c.releaseId,
			memberKey: c.memberKey,
			credentialRef,
			configuration: nativeConfigurationDigest(native),
			sourceEvidence: c.sourceEvidence,
			payload,
			signerIdentity: "publisher",
			platformSigner,
			verifiedAt: now,
			expiresAt: c.expiresAt,
		};
		const signature = sign(
			null,
			Buffer.from(planIdentity(["hobo.native-proof/v1", proof])),
			key.privateKey,
		).toString("base64");
		c.signedProof = { payload: JSON.stringify(proof), signature };
		const open = () =>
			openProductionController("", tenant, {
				async resolve(ref) {
					if (ref === "owner://HOBO_CD_RELEASE_PRODUCER_KEY")
						return { token: publicKeyPem };
					if (ref !== register) throw new Error("Unexpected credential access");
					return { token: JSON.stringify({ v: 1, tenant, active: c }) };
				},
			});
		const admitted = await open();
		expect(admitted?.runtime.nativeRelease).toBeDefined();
		if (provider === "desktop")
			expect(admitted?.runtime.desktopTrust).toBeDefined();
		else expect(admitted?.runtime.nativeRelease?.play).toBeDefined();
		c.signedProof.payload = JSON.stringify({
			...proof,
			payload: hash("different"),
		});
		await expect(open()).rejects.toThrow("Release authority unavailable");
	},
);
it("binds Kubernetes to separate owner inventory and cluster identities and rejects mutable image names", async () => {
	const c = configuration(hash("release"), hash("source"), 1);
	c.target = {
		...c.target,
		provider: "kubernetes",
		environment: "production",
		resourceId: "uid",
		project: "shop",
		account: "cluster-a",
	};
	c.os = "linux";
	c.arch = "arm64";
	c.cluster = {
		profileRef: "clusterprofile/fleet/west/primary",
		server: "https://cluster.example",
		name: "shop",
		container: "api",
		image: `registry.example/shop@${hash("new")}`,
		previousImage: `registry.example/shop@${hash("old")}`,
	};
	c.selectionJson = JSON.stringify({
		schemaVersion: "hobo.cd-kube-fleet.cluster-profiles/v1",
		hub: {
			schemaVersion: "hobo.cd-kube-fleet.hub/v1",
			name: "hub",
			kind: "HUB_KIND_CLUSTER_INVENTORY",
			apiBaseUrl: "https://hub.example:6443",
			credentialRef: "owner://INVENTORY",
			auth: "KUBE_AUTH_BEARER",
		},
		yardId: "yard-us",
		stationId: "station-us",
		provider: "kubernetes",
		envType: "prod",
		regions: ["us-west-1"],
	});
	expect((await configured(c))?.runtime.hostedRelease?.profiles).toBeDefined();
	c.cluster.image = "registry.example/shop:latest";
	await expect(configured(c)).rejects.toThrow();
});
