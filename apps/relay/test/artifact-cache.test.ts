import { describe, expect, it, vi } from "vitest";
import {
	type ArtifactCacheBackend,
	createArtifactCacheHandler,
	createArtifactCacheRouter,
	createHttpArtifactBackend,
	createMemoryArtifactBackend,
} from "../src/artifact-cache.js";

describe("artifact cache router", () => {
	it("selects the lowest-priority healthy backend and fails over when degraded", async () => {
		const primary = createMemoryArtifactBackend("upstash", 1);
		const secondary = createMemoryArtifactBackend("blob", 2);
		const router = createArtifactCacheRouter([secondary, primary]);

		expect((await router.selectPrimary())?.id).toBe("upstash");
		primary.setHealthy(false);
		expect((await router.selectPrimary())?.id).toBe("blob");
		primary.setHealthy(true);
		expect((await router.selectPrimary())?.id).toBe("upstash");
	});

	it("replicates writes to healthy secondaries asynchronously and isolates failures", async () => {
		const tasks: Promise<void>[] = [];
		const errors: string[] = [];
		const primary = createMemoryArtifactBackend("primary", 1);
		const replica = createMemoryArtifactBackend("replica", 2);
		const brokenReplica: ArtifactCacheBackend = {
			id: "broken-replica",
			priority: 3,
			healthy: async () => true,
			head: async () => false,
			get: async () => undefined,
			put: async () => {
				throw new Error("replica write failed");
			},
		};
		const router = createArtifactCacheRouter(
			[primary, replica, brokenReplica],
			{
				waitUntil: (task) => {
					tasks.push(task);
				},
				onReplicationError: (backendId) => {
					errors.push(backendId);
				},
			},
		);

		const bytes = new TextEncoder().encode("turbo-artifact-payload");
		const result = await router.put("hobo", "hash1234", bytes, {
			durationMs: 420,
			tag: "build",
		});
		expect(result.primaryId).toBe("primary");
		expect(result.replicatedTo).toEqual(["replica", "broken-replica"]);
		await Promise.all(tasks);

		const onReplica = await replica.get("hobo", "hash1234");
		expect(onReplica?.durationMs).toBe(420);
		expect(onReplica?.tag).toBe("build");
		expect(new TextDecoder().decode(onReplica?.body)).toBe(
			"turbo-artifact-payload",
		);
		expect(errors).toEqual(["broken-replica"]);
	});

	it("reads through secondary hits and backfills the primary backend", async () => {
		const tasks: Promise<void>[] = [];
		const primary = createMemoryArtifactBackend("primary", 1);
		const secondary = createMemoryArtifactBackend("secondary", 2);
		const payload = new TextEncoder().encode("from-secondary");
		await secondary.put("hobo", "hashabcd", payload, { durationMs: 120 });
		const router = createArtifactCacheRouter([primary, secondary], {
			waitUntil: (task) => {
				tasks.push(task);
			},
		});

		const hit = await router.get("hobo", "hashabcd");
		expect(new TextDecoder().decode(hit?.body)).toBe("from-secondary");
		await Promise.all(tasks);

		expect(await primary.head("hobo", "hashabcd")).toBe(true);
	});

	it("serves HTTP Turborepo v8 endpoints with OIDC bearer enforcement and 503 when unconfigured", async () => {
		const unconfigured = createArtifactCacheHandler({
			verifyBearer: async () => true,
		});
		const noBackendRes = await unconfigured(
			new Request("https://relay.example.com/v8/artifacts/status", {
				headers: { authorization: "Bearer valid" },
			}),
		);
		expect(noBackendRes.status).toBe(503);

		const primary = createMemoryArtifactBackend("primary", 1);
		const secondary = createMemoryArtifactBackend("secondary", 2);
		const pending: Promise<void>[] = [];
		const handler = createArtifactCacheHandler({
			backends: [primary, secondary],
			verifyBearer: async (token) => token === "oidc-token",
			routerOptions: {
				waitUntil: (task) => {
					pending.push(task);
				},
			},
		});

		const unauth = await handler(
			new Request("https://relay.example.com/v8/artifacts/status"),
		);
		expect(unauth.status).toBe(401);

		const badToken = await handler(
			new Request(
				"https://relay.example.com/v8/artifacts/hash9999?teamId=hobo",
				{
					method: "GET",
					headers: { authorization: "Bearer wrong" },
				},
			),
		);
		expect(badToken.status).toBe(401);

		const putRes = await handler(
			new Request(
				"https://relay.example.com/v8/artifacts/hash9999?teamId=hobo",
				{
					method: "PUT",
					headers: {
						authorization: "Bearer oidc-token",
						"x-artifact-duration": "850",
						"x-artifact-tag": "test",
					},
					body: new TextEncoder().encode("compiled-bytes"),
				},
			),
		);
		expect(putRes.status).toBe(200);
		await Promise.all(pending);

		const headRes = await handler(
			new Request(
				"https://relay.example.com/v8/artifacts/hash9999?teamId=hobo",
				{
					method: "HEAD",
					headers: { authorization: "Bearer oidc-token" },
				},
			),
		);
		expect(headRes.status).toBe(200);

		const getRes = await handler(
			new Request(
				"https://relay.example.com/v8/artifacts/hash9999?teamId=hobo",
				{
					method: "GET",
					headers: { authorization: "Bearer oidc-token" },
				},
			),
		);
		expect(getRes.status).toBe(200);
		expect(getRes.headers.get("x-artifact-duration")).toBe("850");
		expect(getRes.headers.get("x-artifact-tag")).toBe("test");
		expect(await getRes.text()).toBe("compiled-bytes");

		const statusRes = await handler(
			new Request("https://relay.example.com/v8/artifacts/status", {
				headers: { authorization: "Bearer oidc-token" },
			}),
		);
		expect(statusRes.status).toBe(200);
		expect(await statusRes.json()).toMatchObject({
			status: "enabled",
			primary: "primary",
		});

		const remoteClient = createHttpArtifactBackend({
			id: "http-mirror",
			priority: 1,
			baseUrl: "https://relay.example.com",
			token: "oidc-token",
			fetchImpl: vi.fn((input, init) => handler(new Request(input, init))),
		});
		expect(await remoteClient.healthy()).toBe(true);
		const fetched = await remoteClient.get("hobo", "hash9999");
		expect(new TextDecoder().decode(fetched?.body)).toBe("compiled-bytes");
	});
});
