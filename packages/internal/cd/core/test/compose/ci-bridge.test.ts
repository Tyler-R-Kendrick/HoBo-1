import { describe, expect, it } from "vitest";
import {
	ArtifactKind,
	AssemblyRule,
	SubscriptionKind,
} from "../../src/_generated/cd_pb.js";
import { createMemoryBackend } from "../../src/artifacts/memory.js";
import { createStoreOver } from "../../src/artifacts/store.js";
import { createArtifactVerifier } from "../../src/artifacts/verifier.js";
import {
	HOBO_CI_COMPONENTS,
	hoboSelfDeliverySources,
} from "../../src/compose/ci-bridge.js";
import {
	type ApplicationDelivery,
	adoptApplicationDelivery,
	type ReleaseIntakeDeps,
} from "../../src/compose/release-intake.js";
import { CD_EVENTS } from "../../src/events.js";
import { createFreightLedger } from "../../src/freight/ledger.js";
import { parseRelease, releaseId } from "../../src/freight/release.js";
import { createReleaseLedger } from "../../src/freight/release-journal.js";
import { DECLARATION_HASH_PARAMETER } from "../../src/ingest/ingest.js";
import { createTrustedPublisherVerifier } from "../../src/ingest/publishers.js";
import {
	APPLICATION_DECLARATION_HASH,
	normalizeApplicationRelease,
	verifyApplicationContent,
} from "../../src/ingest/release-normalization.js";
import { createProvenanceVerifier } from "../../src/provenance/verifier.js";
import { CI_RESULT_EVENT } from "../../src/sources/drivers/hobo-ci.js";
import {
	AUDIENCE,
	GITHUB_ISSUER,
	githubClaims,
	githubPublisher,
	OidcTransport,
	rsaKey,
	signJwt,
} from "../ingest/oidc.js";
import {
	context,
	digestOf,
	FakeAuthorizer,
	json,
	MemoryEventStore,
	RecordingTelemetry,
	T0,
	TENANT,
} from "../sources/support.js";

describe("HoBo delivering itself through CD (ci-bridge)", () => {
	it("hoboSelfDeliverySources names the relay and runner-fleet sources HOBO_CI_COMPONENTS declares", () => {
		const sources = hoboSelfDeliverySources({
			ciPipeline: "Hobo-Labs/HoBo",
		});
		expect(sources.map((source) => [source.name, source.bindle])).toEqual([
			[HOBO_CI_COMPONENTS.relay.source, HOBO_CI_COMPONENTS.relay.bindle],
			[
				HOBO_CI_COMPONENTS.runnerFleet.source,
				HOBO_CI_COMPONENTS.runnerFleet.bindle,
			],
		]);
	});

	it("reads the relay bundle from passing HoBo CI runs", () => {
		const [relay] = hoboSelfDeliverySources({
			ciPipeline: "Hobo-Labs/HoBo",
		});
		expect(relay?.assembly).toBe(AssemblyRule.INDEPENDENT);
		expect(relay?.subscriptions).toHaveLength(1);
		const [subscription] = relay?.subscriptions ?? [];
		expect(subscription?.kind).toBe(SubscriptionKind.HOBO_CI);
		expect(subscription?.locator).toBe("Hobo-Labs/HoBo");
		expect(subscription?.artifactName).toBe("relay/bundle");
		expect(subscription?.artifactKind).toBe(ArtifactKind.FUNCTION_BUNDLE);
	});

	it("keeps HOBO_CI_COMPONENTS: the relay is the hobo-ci-relay Bindle, source and pipeline", () => {
		expect(HOBO_CI_COMPONENTS.relay).toEqual({
			bindle: "hobo-ci-relay",
			source: "hobo-ci-relay",
			pipeline: "hobo-ci-relay",
		});
		expect(Object.isFrozen(HOBO_CI_COMPONENTS.relay)).toBe(true);
	});
});

const key = rsaKey("producer");
const binary = Uint8Array.of(0, 128, 255, 45, 31, 1);
const digest = digestOf(binary);
const producer = {
	required: "producer-verified" as const,
	version: digestOf("policy-1"),
	repository: "acme/shop",
	workflow: ".github/workflows/release.yml",
	ref: "refs/heads/main",
	issuer: GITHUB_ISSUER,
	builderId: "https://builder.example.org",
	signerIdentity: "spiffe://acme/ci/release",
	maxAgeMs: 600000,
	clockSkewMs: 0,
};
const runId = "run-163";
const path = "dist/index.html";
const declarationPath = "app/declaration.json";
const reference = digestOf("approved repository");

async function delivery() {
	const now = () => T0;
	const ctx = context(now);
	const store = new MemoryEventStore();
	const base = { tenant: TENANT, store, now };
	const artifacts = createStoreOver(createMemoryBackend(), base);
	const parsed = parseRelease(
		json({
			v: 1,
			app: "shop",
			version: "1.0.0",
			members: [
				{
					key: "web",
					type: "static",
					entry: "index.html",
					os: "portable",
					arch: "universal",
					content: digest,
				},
			],
		}),
	);
	if (!parsed.ok) throw new Error(json(parsed.reasons));
	const release = parsed.value;
	const id = releaseId(release);
	const producerStore = createStoreOver(createMemoryBackend(), {
		...base,
		store: new MemoryEventStore(),
	});
	const canonical = await normalizeApplicationRelease(
		{ release, memberKey: "web", payload: { kind: "raw", bytes: binary } },
		{ tenant: TENANT, artifacts: producerStore },
		ctx,
	);
	if (!canonical.ok) throw new Error(json(canonical.reasons));
	const expected = canonical.value;
	const declaration = await producerStore.get(APPLICATION_DECLARATION_HASH);
	if (!declaration) throw new Error("missing declaration");
	const declarationHash = APPLICATION_DECLARATION_HASH;
	const statement = new TextEncoder().encode(
		json({
			_type: "https://in-toto.io/Statement/v1",
			predicateType: "https://slsa.dev/provenance/v1",
			subject: [{ name: path, digest: { sha256: digest.slice(7) } }],
			predicate: {
				buildDefinition: {
					buildType: "https://example.org/ci",
					externalParameters: {
						workflow: {
							repository: producer.repository,
							path: producer.workflow,
							ref: producer.ref,
						},
						[DECLARATION_HASH_PARAMETER]: declarationHash,
						releaseId: id,
						memberKey: "web",
						runId,
						attempt: 2,
						outputPath: path,
						declarationPath,
						encoding: "raw",
					},
				},
				runDetails: { builder: { id: producer.builderId } },
			},
		}),
	);
	const bundle = new TextEncoder().encode(
		signJwt(key, {
			iss: GITHUB_ISSUER,
			aud: AUDIENCE,
			sub: producer.signerIdentity,
			tenant: TENANT,
			iat: T0 / 1000 - 10,
			nbf: T0 / 1000 - 10,
			exp: T0 / 1000 + 600,
			codeVersion: { digest: digestOf(statement) },
		}),
	);
	const input: ApplicationDelivery = {
		release,
		runId,
		attempt: 2,
		declarationPath,
		declarationHash,
		outputs: [{ key: "web", path, encoding: "raw", statement, bundle }],
		source: { kind: "ci" },
	};
	const lease = {
		id: runId,
		repository: producer.repository,
		headBranch: "main",
		pipelineId: "shop-build",
		runAttempt: 2,
		result: {
			id: "shop-build",
			status: "succeeded",
			artifacts: [
				{ path, sha256: digest.slice(7) },
				{ path: declarationPath, sha256: declarationHash.slice(7) },
			],
		},
	};
	const oidc = new OidcTransport();
	oidc.issuer(GITHUB_ISSUER, [key], "/keys");
	const http = oidc.transport;
	const authorizer = new FakeAuthorizer();
	const publishers = createTrustedPublisherVerifier({
		...base,
		http,
		authorizer,
	});
	const publisherToken = signJwt(key, githubClaims(T0));
	const provenance = createProvenanceVerifier({
		...base,
		http,
		trustPolicy: {
			hoboJwt: {
				issuer: GITHUB_ISSUER,
				audience: AUDIENCE,
				jwks: { keys: [key.jwk] },
			},
		},
	});
	const state = { available: true, scans: 0, missing: false, swapped: false };
	function restart(): ReleaseIntakeDeps {
		const freight = createFreightLedger({
			...base,
			authorizer,
			artifacts: createArtifactVerifier({ ...base, artifacts, http }),
			telemetry: new RecordingTelemetry(),
		});
		const releases = createReleaseLedger({
			...base,
			freight,
			authorizer,
			verifyNormalized: (release, key, manifest, ctx) =>
				verifyApplicationContent(release, key, manifest, ctx, { artifacts }),
			verifySelection: async (value) =>
				releaseId(value.release) === id &&
				value.selection.kind === "manifest" &&
				value.bindings[0]?.freightId === expected.freightId,
		});
		return {
			...base,
			artifacts,
			freight,
			releases,
			publishers,
			authorizer,
			policy: producer,
			provenance,
			async *readCiEvents() {
				state.scans++;
				if (state.available)
					yield {
						cursor: "1",
						type: CI_RESULT_EVENT,
						data: { detail: json(lease) },
					};
			},
			async readCiArtifact(run, output) {
				if (!state.available || state.missing || run !== runId) return;
				if (output === declarationPath)
					return state.swapped ? binary : declaration;
				if (output === path) return binary;
				return;
			},
			async readExternal(ref, member, ctx) {
				if (ref !== reference || member !== "web")
					throw new Error("invalid selection");
				const artifact = await artifacts.put(
					binary,
					{
						name: "bundle",
						kind: ArtifactKind.STATIC_ASSETS,
						mediaType: "application/octet-stream",
					},
					ctx,
				);
				return {
					ok: true,
					value: { artifact, origin: reference, evidence: [] },
				};
			},
		};
	}
	async function events() {
		const result = [];
		for await (const item of store.readAll()) result.push(item.event);
		return result;
	}
	return {
		ctx,
		publisherToken,
		publishers,
		restart,
		state,
		input,
		statement,
		bundle,
		lease,
		events,
		canonical: canonical.value,
	};
}

describe("signed prebuilt application intake", () => {
	it("records one identity, retains separate origin receipts and replays ten deliveries across restart and CI disconnection", async () => {
		const f = await delivery();
		let deps = f.restart();
		for (let step = 0; step < 10; step++) {
			if (step === 4) {
				f.state.available = false;
				deps = f.restart();
			}
			const result = await adoptApplicationDelivery(f.input, deps, f.ctx);
			if (!result.ok) throw new Error(json(result.reasons));
			expect(result.value.releaseId).toBe(f.canonical.releaseId);
			expect(result.value.bindings[0]?.freightId).toBe(f.canonical.freightId);
			expect(result.value.bindings[0]?.evidenceRefs).toHaveLength(1);
		}
		expect(f.state.scans).toBe(1);
		const {
			readCiEvents: _reader,
			readCiArtifact: _artifact,
			...independent
		} = f.restart();
		const second = await adoptApplicationDelivery(
			{ ...f.input, source: { kind: "repository", reference } },
			independent,
			f.ctx,
		);
		if (!second.ok) throw new Error(json(second.reasons));
		expect(second.value.releaseId).toBe(f.canonical.releaseId);
		expect(second.value.bindings[0]?.freightId).toBe(f.canonical.freightId);
		expect(new Set(second.value.bindings[0]?.evidenceRefs).size).toBe(2);
		const events = await f.events();
		for (const type of [
			CD_EVENTS.FreightRecorded,
			CD_EVENTS.ReleaseRecorded,
			CD_EVENTS.ReleaseEvidenceAttached,
		])
			expect(events.filter((item) => item.type === type)).toHaveLength(1);
		expect(
			(await deps.freight.get(f.canonical.freightId))?.manifest
				?.declarationHash,
		).toBe(APPLICATION_DECLARATION_HASH);
		expect(await deps.releases.isEligible(f.canonical.releaseId, f.ctx)).toBe(
			true,
		);
		expect(json(events)).not.toContain(new TextDecoder().decode(f.bundle));
	});
	it("restricts native leases to the operator's selected pipeline and validates legacy passed events", async () => {
		const f = await delivery();
		const deps = f.restart();
		expect(
			(
				await adoptApplicationDelivery(
					f.input,
					{ ...deps, ciPipelineId: "other" },
					f.ctx,
				)
			).ok,
		).toBe(false);
		f.lease.result.status = "passed";
		f.lease.result.id = runId;
		const legacy = await adoptApplicationDelivery(
			f.input,
			{ ...deps, ciPipelineId: "shop-build" },
			f.ctx,
		);
		expect(legacy).toMatchObject({
			ok: true,
			value: { releaseId: f.canonical.releaseId },
		});
	});
	it("shares authenticated manifest and attestation ingress without requiring any CI reader", async () => {
		const f = await delivery();
		const {
			readCiEvents: _reader,
			readCiArtifact: _output,
			...deps
		} = f.restart();
		const external = {
			kind: "manifest" as const,
			reference,
			publisherToken: f.publisherToken,
		};
		expect(
			(await f.publishers.trust(githubPublisher({ bindles: ["other"] }), f.ctx))
				.ok,
		).toBe(true);
		expect(
			await adoptApplicationDelivery(
				{ ...f.input, source: external },
				deps,
				f.ctx,
			),
		).toMatchObject({ ok: false });
		expect((await f.events()).map((item) => item.type)).toEqual([
			CD_EVENTS.PublisherTrusted,
		]);
		expect((await f.publishers.trust(githubPublisher(), f.ctx)).ok).toBe(true);
		for (const kind of ["manifest", "attestation"] as const) {
			const result = await adoptApplicationDelivery(
				{ ...f.input, source: { ...external, kind } },
				deps,
				f.ctx,
			);
			if (!result.ok) throw new Error(json(result.reasons));
			expect(result.value.releaseId).toBe(f.canonical.releaseId);
			expect(result.value.bindings[0]?.evidenceRefs).toHaveLength(1);
		}
		expect(f.state.scans).toBe(0);
		expect(json(await f.events())).not.toContain(f.publisherToken);
	});
	it("refuses failed, cancelled, foreign or mismatched attempts and missing or swapped outputs without publication", async () => {
		const f = await delivery();
		const deps = f.restart();
		const adopt = () => adoptApplicationDelivery(f.input, deps, f.ctx);
		for (const status of ["failed", "cancelled"]) {
			f.lease.result.status = status;
			expect((await adopt()).ok).toBe(false);
		}
		f.lease.result.status = "succeeded";
		f.lease.repository = "foreign/shop";
		expect((await adopt()).ok).toBe(false);
		f.lease.repository = producer.repository;
		f.lease.runAttempt = 3;
		expect((await adopt()).ok).toBe(false);
		f.lease.runAttempt = 2;
		f.state.missing = true;
		expect((await adopt()).ok).toBe(false);
		f.state.missing = false;
		f.state.swapped = true;
		expect((await adopt()).ok).toBe(false);
		f.state.swapped = false;
		expect(
			(await adoptApplicationDelivery({ ...f.input, attempt: 1 }, deps, f.ctx))
				.ok,
		).toBe(false);
		expect(
			(
				await adoptApplicationDelivery(
					{ ...f.input, declarationHash: digestOf("other") },
					deps,
					f.ctx,
				)
			).ok,
		).toBe(false);
		expect(
			(
				await adoptApplicationDelivery(f.input, deps, {
					...f.ctx,
					tenant: "other",
				})
			).ok,
		).toBe(false);
		f.bundle[0] = 0;
		expect((await adopt()).ok).toBe(false);
		expect(await f.events()).toEqual([]);
	});
});
