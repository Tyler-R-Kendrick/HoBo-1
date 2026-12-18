import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { setupTest } from "rivetkit/test";
import { createRivetAsyncKvClient } from "../src/rivet-kv-client.ts";
import { createRivetAsyncKvActor } from "../src/rivet-kv-runtime.ts";
import { startFixtureEngine } from "./support/rivet-test-engine.js";
import { waitForHttpReady } from "./wait-for-http-ready.mts";

const token = "local-test-token";
const engine = await startFixtureEngine(token, 1);
const publicUrl = engine.endpoint;
const httpPort = engine.httpPort();

const callbacks = [];
const storage = createRivetAsyncKvActor({
	actorName: "store",
	semanticDigest: `sha256:${"a".repeat(64)}`,

	verifyIngress: ({ actorName }) => actorName === "store",
	authorize: ({ actorKey, headers }) =>
		["tenant-a", "tenant-b"].includes(actorKey[0]) &&
		headers.get("authorization") === "test",
});
const registry = setup({
	use: { store: storage.actor },
	noWelcome: true,
	endpoint: publicUrl,
	token,
	startEngine: false,
	httpHost: "127.0.0.1",
	httpPort,
	shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
});
try {
	await waitForHttpReady(publicUrl, engine.child);
	const { client } = await setupTest(
		{
			onTestFinished(callback) {
				callbacks.push(callback);
			},
		},
		registry,
	);

	const withinSetupDeadline = async (promise, deadline) => {
		let timer;
		try {
			return await Promise.race([
				promise,
				new Promise((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("Rivet setup timed out")),
						Math.max(0, deadline - Date.now()),
					);
				}),
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};
	const resolveReady = async (actorKey) => {
		const deadline = Date.now() + 30_000;
		let actorId;
		while (actorId === undefined) {
			try {
				actorId = await withinSetupDeadline(
					client.store.getOrCreate(actorKey).resolve(),
					deadline,
				);
			} catch (error) {
				if (
					error.group !== "depot" ||
					error.code !== "overloaded" ||
					Date.now() >= deadline
				)
					throw error;
				await new Promise((resolve) => setTimeout(resolve, 150));
			}
		}
		const handle = client.store.getForId(actorId);
		while (Date.now() < deadline) {
			try {
				const response = await withinSetupDeadline(
					handle.fetch("/health", {
						method: "GET",
						redirect: "error",
						signal: AbortSignal.timeout(1_000),
					}),
					deadline,
				);
				const body = await withinSetupDeadline(response.json(), deadline);
				if (response.status === 404 && body.error === "not-found")
					return { actorId, handle };
			} catch {
				void handle;
			}
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
		throw new Error(
			"Rivet actor was not ready within the bounded setup deadline",
		);
	};
	const bound = async (tenant, drop) => {
		const actorKey = [tenant, "application"];

		const { actorId, handle } = await resolveReady(actorKey);
		return createRivetAsyncKvClient({
			semanticDigest: `sha256:${"a".repeat(64)}`,
			actorName: "store",
			actorId,
			actorKey,
			verifyTransport: (claim) =>
				claim.actorId === actorId && claim.singleDispatch === true,
			fetch: async (path, init) => {
				const headers = new Headers(init.headers);
				headers.set("authorization", "test");
				const response = await handle.fetch(path, { ...init, headers });
				if (drop && path === "/set") {
					await response.arrayBuffer();
					throw new Error("lost acknowledgement");
				}
				return response;
			},
		});
	};
	const first = await bound("tenant-a", false);
	const second = await bound("tenant-b", false);
	const denied = await bound("tenant-c", false);
	const expect = (condition, message) => {
		if (!condition) throw new Error(message);
	};
	expect(
		(await first.set("key", Uint8Array.of(0, 255, 128))).status === "ok",
		"set failed",
	);
	const firstValue = await first.get("key");
	expect(
		firstValue.status === "ok" &&
			Buffer.from(firstValue.value).equals(Buffer.from([0, 255, 128])),
		"byte read failed",
	);
	const missing = await second.get("key");
	expect(
		missing.status === "ok" && missing.value === undefined,
		"actor isolation failed",
	);
	expect(
		(await second.set("key", Uint8Array.of(7))).status === "ok",
		"second actor set failed",
	);
	expect((await first.exists("key")).value === true, "exists failed");
	expect(
		(await denied.set("key", Uint8Array.of(1))).status === "denied",
		"unauthorized actor wrote",
	);
	const dropped = await bound("tenant-a", true);
	expect(
		(await dropped.set("uncertain", Uint8Array.of(9))).status === "unknown",
		"lost write reply was not unknown",
	);
	const observed = await first.get("uncertain");
	expect(
		observed.status === "ok" &&
			Buffer.from(observed.value).equals(Buffer.from([9])),
		"lost write effect was not durable",
	);

	const { actorId } = await resolveReady(["tenant-a", "application"]);
	let gatewayAttempts = 0;
	const monitored = createClient({
		endpoint: publicUrl,
		token,
		fetch: async (url, init) => {
			gatewayAttempts++;
			expect(init.redirect === "error", "redirect policy was lost");
			const reply = await fetch(url, init);
			await reply.arrayBuffer();
			expect(
				(await first.set("interleaved", Uint8Array.of(2))).status === "ok",
				"competing write failed",
			);
			return Response.json(
				{
					group: "actor",
					code: "dropped_reply",
					message: "simulated lifecycle error",
				},
				{ status: 503 },
			);
		},
	});
	try {
		const handle = monitored.store.getForId(actorId);
		const single = createRivetAsyncKvClient({
			actorName: "store",
			actorId,
			actorKey: ["tenant-a", "application"],
			semanticDigest: `sha256:${"a".repeat(64)}`,
			verifyTransport: (claim) =>
				claim.actorId === actorId && claim.singleDispatch,
			fetch: (path, init) => {
				const headers = new Headers(init.headers);
				headers.set("authorization", "test");
				return handle.fetch(path, { ...init, headers });
			},
		});
		expect(
			(await single.set("interleaved", Uint8Array.of(1))).status === "unknown",
			"dropped reply was not unknown",
		);
		expect(
			gatewayAttempts === 1,
			"fixed-ID request retried after the lost reply",
		);
		const interleaved = await first.get("interleaved");
		expect(
			interleaved.status === "ok" &&
				Buffer.from(interleaved.value).equals(Buffer.from([2])),
			"retry overwrote the competing writer",
		);
	} finally {
		await monitored.dispose();
	}
	expect((await first.delete("key")).status === "ok", "delete failed");
	expect((await first.exists("key")).value === false, "delete was not visible");
	const other = await second.get("key");
	expect(
		other.status === "ok" && Buffer.from(other.value).equals(Buffer.from([7])),
		"actor instances were not isolated",
	);
	process.stdout.write(
		"rivet-kv-live-ok restart=unverified ingress=unverified owner-fence=unverified receipt-auth=unverified host-journal=unverified",
	);
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engine.log}\n`);
	throw error;
} finally {
	try {
		for (const callback of callbacks) await callback();
		await registry.shutdown();
	} finally {
		await engine.stop();
	}
}
