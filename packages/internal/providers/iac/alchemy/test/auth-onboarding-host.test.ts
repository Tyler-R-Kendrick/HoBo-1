import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Domain from "@alchemy.run/domain";
import { NodeHttpServer } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { afterEach, describe, expect, it } from "vitest";
import {
	AlchemyProfileName,
	AlchemyStageName,
	AuthBasePath,
	AuthOnboardingApi,
	AuthSessionId,
	agentActor,
	authSessionClient,
	BetterAuthIssuerPort,
	BoxId,
	IssuerOrigin,
	OwnerKeyLocator,
	OwnerVaultPort,
	ownerActor,
	PrincipalId,
	SessionHandleDigest,
	SigningKeyFingerprint,
	TtlSeconds,
	WorkspaceAuthId,
} from "../src/domain/identity/index.js";
import { readCheckpoint } from "../src/host/checkpoint.js";
import {
	createAuthOnboardingInMemoryLayer,
	createAuthOnboardingSqliteLayer,
	createSignedAuthSessionMiddlewareLayer,
	signAuthActorProof,
} from "../src/host/identity/index.js";
import { createNodeSqliteDriver } from "./support/node-sqlite-driver.js";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const SIGNING_KEY = Redacted.make("hobo-test-auth-rpc-signing-key-32bytes");
const FINGERPRINT_V1 = SigningKeyFingerprint.make(
	"sha256:0123456789abcdef0123456789abcdef",
);

const VaultPortStub = OwnerVaultPort.toLayer(
	Effect.succeed({
		verifyKeyLocator: () =>
			Effect.succeed({
				signingKeyFingerprint: FINGERPRINT_V1,
				reusableAcrossBoxes: true,
			}),
		invalidateCachedAccess: () => Effect.succeed({ invalidated: true }),
	}),
);

const IssuerPortStub = BetterAuthIssuerPort.toLayer(
	Effect.succeed({
		bootstrapIssuer: ({ signingKeyFingerprint }) =>
			Effect.succeed({
				migrationsApplied: true,
				signingKeyFingerprint,
			}),
		verifySessionHandle: () =>
			Effect.succeed({
				active: true,
				principalId: PrincipalId.make("user:owner-1"),
			}),
		revokeSessionHandle: () => Effect.succeed({ revoked: true }),
	}),
);

const SignedMiddleware = createSignedAuthSessionMiddlewareLayer(SIGNING_KEY);

describe("@hobo/iac-alchemy/host/identity portable AuthOnboarding hosting (InMemory, HTTP, SQLite)", () => {
	it("enforces signed AuthSessionMiddleware and ownership boundaries in-process and over real HTTP transport", async () => {
		const workspaceId = WorkspaceAuthId.make("ws-http-1");
		const owner = PrincipalId.make("user:owner-http");
		const otherOwner = PrincipalId.make("user:other-http");
		const agent = PrincipalId.make("agent:bot-http");
		const ownerProof = signAuthActorProof(ownerActor(owner), SIGNING_KEY);
		const otherProof = signAuthActorProof(ownerActor(otherOwner), SIGNING_KEY);
		const agentProof = signAuthActorProof(agentActor(agent), SIGNING_KEY);

		const InMemoryWorld = createAuthOnboardingInMemoryLayer(
			VaultPortStub,
			IssuerPortStub,
			SignedMiddleware,
		);

		const inProcessResult = await Effect.runPromise(
			Effect.gen(function* () {
				const ownerClient = yield* AuthOnboardingApi.clientInProcess.pipe(
					Effect.provide(authSessionClient(ownerProof)),
				);
				const otherClient = yield* AuthOnboardingApi.clientInProcess.pipe(
					Effect.provide(authSessionClient(otherProof)),
				);
				const agentClient = yield* AuthOnboardingApi.clientInProcess.pipe(
					Effect.provide(authSessionClient(agentProof)),
				);
				const tamperedClient = yield* AuthOnboardingApi.clientInProcess.pipe(
					Effect.provide(authSessionClient("tampered.header")),
				);

				const started = yield* ownerClient.BeginOnboarding({
					aggregateId: workspaceId,
					profileName: AlchemyProfileName.make("default"),
					stage: AlchemyStageName.make("dev"),
					vaultProvider: "owner-store",
					signingKeyLocator: OwnerKeyLocator.make("owner://HOBO_AUTH_SECRET"),
					initialBoxId: BoxId.make("box-http-1"),
				});
				const ownerView = yield* ownerClient.WorkspaceOnboardingView.get(
					workspaceId,
					{ atLeast: readCheckpoint(started) },
				);
				const otherDenied = yield* otherClient.WorkspaceOnboardingView.get(
					workspaceId,
					{ atLeast: readCheckpoint(started) },
				).pipe(Effect.flip);
				const agentDenied = yield* agentClient.WorkspaceOnboardingView.get(
					workspaceId,
					{ atLeast: readCheckpoint(started) },
				).pipe(Effect.flip);
				const tamperedDenied = yield* tamperedClient
					.AuthorizeBox({
						aggregateId: workspaceId,
						boxId: BoxId.make("box-2"),
					})
					.pipe(Effect.flip);
				return { ownerView, otherDenied, agentDenied, tamperedDenied };
			}).pipe(Effect.scoped, Effect.provide(InMemoryWorld)),
		);

		expect(inProcessResult.ownerView?._tag).toBe("VaultConfigured");
		expect(inProcessResult.otherDenied._tag).toBe("NotWorkspaceOwner");
		expect(inProcessResult.agentDenied._tag).toBe("NotWorkspaceOwner");
		expect(inProcessResult.tamperedDenied._tag).toBe("UnauthorizedAuthRequest");

		const ApiServer = Layer.unwrap(
			Effect.gen(function* () {
				const api = yield* AuthOnboardingApi;
				return HttpServer.serve()(api.fetch);
			}),
		).pipe(
			Layer.provide(
				createAuthOnboardingInMemoryLayer(
					VaultPortStub,
					IssuerPortStub,
					SignedMiddleware,
				),
			),
			Layer.provideMerge(NodeHttpServer.layerTest),
		);
		const HttpWorld = Layer.provideMerge(Domain.protocolHttp(""), ApiServer);

		const httpResult = await Effect.runPromise(
			Effect.gen(function* () {
				const ownerClient = yield* AuthOnboardingApi.client.pipe(
					Effect.provide(authSessionClient(ownerProof)),
				);
				const started = yield* ownerClient.BeginOnboarding({
					aggregateId: workspaceId,
					profileName: AlchemyProfileName.make("default"),
					stage: AlchemyStageName.make("prod"),
					vaultProvider: "infisical",
					signingKeyLocator: OwnerKeyLocator.make("owner://HOBO_AUTH_SECRET"),
					initialBoxId: BoxId.make("box-http-a"),
				});
				yield* ownerClient.ConfigureBetterAuthIssuer({
					aggregateId: workspaceId,
					issuerOrigin: IssuerOrigin.make("https://auth.http.example"),
					basePath: AuthBasePath.make("/api/auth"),
					storageKind: "sqlite-shared",
				});
				const readyView = yield* ownerClient.WorkspaceOnboardingView.get(
					workspaceId,
					{ atLeast: readCheckpoint(started) },
				);
				return { readyView };
			}).pipe(Effect.scoped, Effect.provide(HttpWorld)),
		);

		expect(
			httpResult.readyView?._tag === "ProvisioningIssuer" ||
				httpResult.readyView?._tag === "Ready",
		).toBe(true);
	});

	it("persists workspace onboarding and reusable sessions across SQLite restarts and cross-box logins", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-identity-host-sqlite-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "auth-onboarding.sqlite");
		const workspaceId = WorkspaceAuthId.make("ws-sqlite-1");
		const sessionId = AuthSessionId.make("sess-sqlite-1");
		const owner = PrincipalId.make("user:owner-sqlite");
		const ownerProof = signAuthActorProof(ownerActor(owner), SIGNING_KEY);
		const box1 = BoxId.make("box-mac-1");
		const box2 = BoxId.make("box-linux-2");
		const issuerOrigin = IssuerOrigin.make("https://auth.sqlite.localhost");
		const handleDigest = SessionHandleDigest.make(
			"sha256:aabbccddeeff00112233445566778899",
		);

		const firstDriver = createNodeSqliteDriver({ path: dbPath });
		try {
			const FirstWorld = createAuthOnboardingSqliteLayer(
				firstDriver,
				VaultPortStub,
				IssuerPortStub,
				SignedMiddleware,
			);
			await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* AuthOnboardingApi.clientInProcess.pipe(
						Effect.provide(authSessionClient(ownerProof)),
					);
					yield* client.BeginOnboarding({
						aggregateId: workspaceId,
						profileName: AlchemyProfileName.make("default"),
						stage: AlchemyStageName.make("dev"),
						vaultProvider: "owner-store",
						signingKeyLocator: OwnerKeyLocator.make("owner://HOBO_AUTH_SECRET"),
						initialBoxId: box1,
					});
					const estReceipt = yield* client.EstablishAuthSession({
						aggregateId: sessionId,
						workspaceId,
						issuerOrigin,
						handleDigest,
						signingKeyFingerprint: FINGERPRINT_V1,
						boxId: box1,
						ttlSeconds: TtlSeconds.make(3600),
						allowCrossBoxReuse: true,
					});
					yield* client.ActiveSessionView.get(sessionId, {
						atLeast: readCheckpoint(estReceipt),
					});
				}).pipe(Effect.scoped, Effect.provide(FirstWorld)),
			);
		} finally {
			firstDriver.close();
		}

		const reopenedDriver = createNodeSqliteDriver({ path: dbPath });
		try {
			const ReopenedWorld = createAuthOnboardingSqliteLayer(
				reopenedDriver,
				VaultPortStub,
				IssuerPortStub,
				SignedMiddleware,
			);
			const resumed = await Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* AuthOnboardingApi.clientInProcess.pipe(
						Effect.provide(authSessionClient(ownerProof)),
					);
					const restartReceipt = yield* client.ResumeAuthSession({
						aggregateId: sessionId,
						boxId: box1,
						signingKeyFingerprint: FINGERPRINT_V1,
						boxAuthorizedByWorkspace: true,
					});
					const crossBoxReceipt = yield* client.ResumeAuthSession({
						aggregateId: sessionId,
						boxId: box2,
						signingKeyFingerprint: FINGERPRINT_V1,
						boxAuthorizedByWorkspace: true,
					});
					const view = yield* client.ActiveSessionView.get(sessionId, {
						atLeast: readCheckpoint(crossBoxReceipt),
					});
					return { restartReceipt, crossBoxReceipt, view };
				}).pipe(Effect.scoped, Effect.provide(ReopenedWorld)),
			);

			expect(resumed.view?._tag).toBe("Active");
			if (resumed.view?._tag === "Active") {
				expect(resumed.view.resumeCount).toBe(2);
				expect(resumed.view.observedBoxes).toEqual([box1, box2]);
			}
		} finally {
			reopenedDriver.close();
		}
	});
});
