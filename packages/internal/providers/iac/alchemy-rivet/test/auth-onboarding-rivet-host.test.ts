import { rmSync } from "node:fs";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import {
	AuthSessionId,
	BetterAuthIssuerPort,
	BoxId,
	NonEmptyReason,
	OwnerVaultPort,
	PrincipalId,
	SessionHandleDigest,
	SigningKeyFingerprint,
	WorkspaceAuthId,
} from "@hobo/iac-alchemy/domain/identity";
import { createSignedAuthSessionMiddlewareLayer } from "@hobo/iac-alchemy/host/identity";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { setupTest } from "rivetkit/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostedObjectNames } from "../../../../../../test/rivet-domain-host.js";
import {
	type CoordinatedSessionEvent,
	createAuthOnboardingRivetLayer,
	createAuthSessionCoordinatorRegistry,
} from "../src/host/identity.js";
import { startLocalRivetTestEngine } from "./support/rivet-test-engine.js";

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

describe("@hobo/iac-alchemy-rivet/host/identity Rivet AuthOnboarding hosting (InMemory, HTTP, SQLite, Rivet)", () => {
	it("hosts AuthOnboarding on a Rivet node", async () => {
		const buildLayer = (pool: Layer.Layer<PoolHost>) =>
			createAuthOnboardingRivetLayer({
				name: "AuthOnboarding",
				main: import.meta.url,
				pool,
				vaultPort: VaultPortStub,
				issuerPort: IssuerPortStub,
				sessionMiddleware: SignedMiddleware,
			});
		expect(await hostedObjectNames(buildLayer)).toEqual(["AuthOnboarding"]);
	});

	it("coordinates cross-box sessions in RivetKit SQLite, broadcasts revocation, and expires scheduled sessions via setupTest", async (testCtx) => {
		const engine = await startLocalRivetTestEngine();
		const registry = createAuthSessionCoordinatorRegistry({
			endpoint: engine.endpoint,
			token: engine.token,
			httpHost: engine.httpHost,
			httpPort: engine.httpPort,
			startEngine: false,
			noWelcome: true,
			shutdown: { gracePeriodMs: 2_000, disableSignalHandlers: true },
		});

		try {
			const { client } = await setupTest(testCtx, registry);
			const coordinator = client.authSessionCoordinator.getOrCreate([
				"ws-rivet-prod-1",
			]);
			const conn = coordinator.connect();
			const events: CoordinatedSessionEvent[] = [];
			conn.on("sessionUpdated", (payload: CoordinatedSessionEvent) => {
				events.push(payload);
			});

			try {
				const registered = await conn.registerSession({
					sessionId: AuthSessionId.make("sess-rivet-1"),
					workspaceId: WorkspaceAuthId.make("ws-rivet-prod-1"),
					principalId: PrincipalId.make("user:owner-rivet"),
					handleDigest: SessionHandleDigest.make(
						"sha256:11223344556677889900aabbccddeeff",
					),
					signingKeyFingerprint: FINGERPRINT_V1,
					boxId: BoxId.make("box-rivet-1"),
					allowCrossBox: true,
					ttlMs: 10_000,
				});
				expect(registered.status).toBe("active");

				const crossBoxResumed = await conn.resumeSession({
					sessionId: AuthSessionId.make("sess-rivet-1"),
					boxId: BoxId.make("box-rivet-2"),
					signingKeyFingerprint: FINGERPRINT_V1,
				});
				expect(crossBoxResumed.resumed).toBe(true);
				expect(crossBoxResumed.session?.observedBoxes).toEqual([
					"box-rivet-1",
					"box-rivet-2",
				]);

				const revoked = await conn.revokeSession({
					sessionId: AuthSessionId.make("sess-rivet-1"),
					reason: NonEmptyReason.make("signed-out-on-box-2"),
				});
				expect(revoked?.status).toBe("revoked");

				const afterRevoke = await conn.resumeSession({
					sessionId: AuthSessionId.make("sess-rivet-1"),
					boxId: BoxId.make("box-rivet-1"),
					signingKeyFingerprint: FINGERPRINT_V1,
				});
				expect(afterRevoke.resumed).toBe(false);
				expect(afterRevoke.reason).toBe("session-revoked");

				await vi.waitFor(() => {
					expect(
						events.some(
							(entry) =>
								entry.action === "revoked" &&
								entry.session.sessionId === "sess-rivet-1",
						),
					).toBe(true);
				});

				await conn.registerSession({
					sessionId: AuthSessionId.make("sess-rivet-expiring"),
					workspaceId: WorkspaceAuthId.make("ws-rivet-prod-1"),
					principalId: PrincipalId.make("user:owner-rivet"),
					handleDigest: SessionHandleDigest.make(
						"sha256:ffeeddccbbaa00998877665544332211",
					),
					signingKeyFingerprint: FINGERPRINT_V1,
					boxId: BoxId.make("box-rivet-1"),
					allowCrossBox: true,
					ttlMs: 60,
				});

				await expect
					.poll(
						async () => {
							const sessions = await conn.listSessions();
							return sessions.find(
								(entry) => entry.sessionId === "sess-rivet-expiring",
							)?.status;
						},
						{ timeout: 5_000, interval: 25 },
					)
					.toBe("expired");

				const sessionRejectedByRivetSchema = {
					sessionId: "",
					workspaceId: "",
					principalId: "",
					handleDigest: "bad",
					signingKeyFingerprint: "bad",
					boxId: "",
					allowCrossBox: true,
					ttlMs: 1,
				} as never;
				await expect(
					conn.registerSession(sessionRejectedByRivetSchema),
				).rejects.toThrow();
			} finally {
				await conn.dispose();
			}
		} finally {
			await registry.shutdown();
			await engine.stop();
		}
	}, 20_000);
});
