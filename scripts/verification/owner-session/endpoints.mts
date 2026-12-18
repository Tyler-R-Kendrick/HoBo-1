import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	request,
	type ServerResponse,
} from "node:http";
import { text } from "node:stream/consumers";
import { setImmediate as turn } from "node:timers/promises";
import { type Browser, chromium } from "playwright";
import {
	isJsonBoolean,
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonObject,
} from "../../../apps/cli/dist/json.js";
import { createOwnerDevice } from "../../../apps/cli/dist/owner-device.js";
import { deliverPaired } from "../../../apps/cli/dist/owner-device-delivery.js";
import {
	OWNER_READ_ATTEMPTS,
	OwnerDeviceFailure,
} from "../../../apps/cli/dist/owner-device-failure.js";
import { ownerDeviceView } from "../../../apps/cli/dist/owner-device-view.js";

type Device = ReturnType<typeof createOwnerDevice>;
type Dispatch = Parameters<typeof deliverPaired>[5];
const loopback = "127.0.0.1";
const missing = "HOBO_CI_SECRET_STORE_NOT_CONNECTED";

async function localhost(
	handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
) {
	let failure: Error | undefined;
	const server = createServer((req, res) => {
		void handler(req, res).catch((error: Error) => {
			failure = error;
			res.destroy();
		});
	});
	server.listen(0, loopback);
	await once(server, "listening");
	const address = server.address();
	assert(address && !isJsonString(address) && address.address === loopback);
	return {
		port: address.port,
		origin: `http://${loopback}:${address.port}`,
		async close() {
			const closed = once(server, "close");
			server.close();
			server.closeAllConnections();
			await closed;
			if (failure) throw failure;
		},
	};
}

function dispatchVia(port: number): Dispatch {
	return (target) =>
		new Promise((resolve, reject) => {
			const dispatch = request(
				{
					hostname: loopback,
					port,
					method: "POST",
					path: `/${target}`,
					headers: { "content-type": "application/json" },
					agent: false,
					signal: AbortSignal.timeout(5000),
				},
				(response) => {
					void text(response)
						.then((body) => {
							const value = parseJsonObject(body);
							assert(
								isJsonBoolean(value.ok) &&
									isJsonString(value.status) &&
									isJsonString(value.code) &&
									value.tool === "ci",
							);
							resolve({
								ok: value.ok,
								status: value.status,
								code: value.code,
								tool: value.tool,
								output: value.output,
							});
						})
						.catch(reject);
				},
			);
			dispatch.on("error", reject);
			dispatch.end(JSON.stringify({ target }));
		});
}

async function relayFixture() {
	const attempts: string[] = [];
	const dispatched: string[] = [];
	const server = await localhost(async (req, res) => {
		assert.equal(req.method, "POST");
		assert.equal(req.headers["content-type"], "application/json");
		const { target } = parseJsonObject(await text(req));
		assert(target === "preview" || target === "production");
		assert.equal(req.url, `/${target}`);
		attempts.push(target);
		res.setHeader("content-type", "application/json");
		if (attempts.length === 1) {
			res.end(
				JSON.stringify({
					ok: false,
					status: "error",
					code: missing,
					tool: "ci",
					output: null,
				}),
			);
			return;
		}
		dispatched.push(target);
		if (target === "production") {
			res.destroy();
			return;
		}
		const delivery = {
			node: target,
			state: "PROMOTED",
			freightId: "synthetic",
		};
		res.end(
			JSON.stringify({
				ok: true,
				tool: "ci",
				status: "ok",
				code: "HOBO_CI_DEPLOYED",
				output: { data: { delivery } },
			}),
		);
	});
	return { server, attempts, dispatched, dispatch: dispatchVia(server.port) };
}

function operation(device: Device, dispatch: Dispatch) {
	const reports: string[] = [];
	let approvals = 0;
	let checks = 0;
	const done = async () => {
		if (!(await device.paired)) return "closed";
		const reply = await device.request("elicitation/create", {
			mode: "form",
			message: "Approve the simulated relay",
			requestedSchema: {
				type: "object",
				properties: {
					approved: { type: "boolean", title: "Approve simulation" },
				},
				required: ["approved"],
			},
		});
		if (
			!isJsonObject(reply) ||
			reply.action !== "accept" ||
			!isJsonObject(reply.content) ||
			reply.content.approved !== true
		)
			return "declined";
		approvals++;
		await deliverPaired(
			device.request,
			device.signal,
			(status, code) => {
				reports.push(`${status} ${code ?? ""}`);
				device.progress(`HoBo · ${status}${code ? ` · ${code}` : ""}`);
			},
			async () => {
				checks++;
			},
			device.active,
			dispatch,
		);
		return "finished";
	};
	return {
		reports,
		approvals: () => approvals,
		checks: () => checks,
		finished: done().catch((error: Error) =>
			error instanceof OwnerDeviceFailure ? error.code : "unexpected",
		),
	};
}

function outcome(run: ReturnType<typeof operation>) {
	return Promise.race([
		run.finished,
		once(AbortSignal.timeout(12000), "abort").then(() => {
			throw new Error("The owner operation did not settle.");
		}),
	]);
}

function verifyMissedHandshake(attempts: JsonObject[]) {
	const packets = attempts.filter(
		(p) => p.seq === 0 || isJsonObject(p.recover),
	);
	assert.equal(packets.length, 6);
	for (const start of [0, 3]) {
		const first = packets[start];
		assert(first?.seq === 0);
		assert(
			JSON.stringify(packets[start + 1]?.recover) === JSON.stringify(first),
		);
		assert(JSON.stringify(packets[start + 2]) === JSON.stringify(first));
	}
	assert(packets[0]?.key !== packets[3]?.key);
}

type Fault =
	| "upstream"
	| "transport"
	| "partial"
	| "deadline"
	| "unstable"
	| "outage"
	| "expiry";
async function browserFixture(
	device: Device,
	approved: () => number,
	cut: Fault,
) {
	function interrupt(res: ServerResponse) {
		if (cut === "transport") res.destroy();
		else if (cut === "partial")
			res.writeHead(200, { "content-type": "text/plain" }).end("truncated");
	}
	const handshakes: JsonObject[] = [];
	let repliesLost = 0;
	let recovered = 0;
	let reply: string | undefined;
	const dropped = new Set<string>();
	const attempts: JsonObject[] = [];
	let answerLost = false;
	let lastAnswer: JsonObject | undefined;
	const server = await localhost(async (req, res) => {
		res.setHeader("cache-control", "no-store");
		if (req.url === "/favicon.ico") {
			res.writeHead(204).end();
			return;
		}
		if (req.method === "GET" && req.url === `/${device.fingerprint}`) {
			res.setHeader("content-type", "text/html; charset=utf-8");
			res.end(ownerDeviceView("simulation", device.expires));
			return;
		}
		assert.equal(req.method, "POST");
		assert.equal(req.url, "/exchange");
		assert.equal(req.headers.origin, `http://${req.headers.host}`);
		assert.equal(req.headers["content-type"], "application/json");
		const packet = parseJsonObject(await text(req));
		attempts.push(packet);
		if (
			cut === "upstream" &&
			packet.seq === 0 &&
			isJsonString(packet.key) &&
			!dropped.has(packet.key)
		) {
			dropped.add(packet.key);
			res.writeHead(503).end();
			return;
		}
		if (cut === "outage" || (cut === "unstable" && packet.seq !== 0)) {
			res.writeHead(503).end();
			return;
		}
		const before = approved();
		const sealed = device.packet(packet);
		if (!sealed) {
			res.writeHead(403).end();
			return;
		}
		assert(!sealed.includes(device.code));
		if (
			packet.seq === 0 &&
			cut !== "expiry" &&
			cut !== "upstream" &&
			cut !== "unstable"
		) {
			reply = sealed;
			handshakes.push(packet);
			assert(device.packet(packet) === undefined);
			const changed = Object.assign(Object.create(null), packet, {
				body: String(packet.body).slice(2),
			});
			assert(device.packet({ recover: changed }) === undefined);
			repliesLost++;
			interrupt(res);
			return;
		}
		if (isJsonObject(packet.recover)) {
			assert(
				JSON.stringify(packet.recover) === JSON.stringify(handshakes.at(-1)),
			);
			assert(sealed === reply);
			recovered++;
		}
		await turn();
		if (approved() !== before) {
			lastAnswer = packet;
			answerLost = true;
			interrupt(res);
			return;
		}
		res.writeHead(200, { "content-type": "text/plain" }).end(sealed);
	});
	return {
		server,
		handshakes,
		attempts,
		verify() {
			assert(repliesLost >= 3 && recovered === repliesLost);
			assert(answerLost && lastAnswer);
			assert(device.packet(lastAnswer) === undefined);
			for (const packet of handshakes)
				assert(device.packet({ recover: packet }) === undefined);
		},
	};
}

async function recoverThroughBrowser(browser: Browser, fault: Fault) {
	let now = Date.now();
	const device = createOwnerDevice("synthetic relay", () => now);
	const relay = await relayFixture();
	const run = operation(device, relay.dispatch);
	const portal = await browserFixture(device, run.approvals, fault);
	const context = await browser.newContext({ serviceWorkers: "block" });
	try {
		const errors: string[] = [];
		context.setDefaultTimeout(12000);
		await context.route("**/*", (route) => {
			if (new URL(route.request().url()).origin === portal.server.origin)
				return route.continue();
			errors.push("non-loopback origin");
			return route.abort();
		});
		const page = await context.newPage();
		page.on("pageerror", (error) => errors.push(error.name));
		await page.goto(`${portal.server.origin}/${device.fingerprint}`);
		const pair = page.getByRole("button", {
			name: "Pair browser",
			exact: true,
		});
		if (fault === "deadline") {
			const wrong = device.code === "0000000000" ? "1111111111" : "0000000000";
			await page.locator("[name=pin]").fill(wrong);
			await pair.click();
			await page.getByText(/Code not accepted/).waitFor();
			assert.equal(run.approvals(), 0);
			assert.equal(portal.attempts.filter((p) => p.seq === 0).length, 1);
			assert.equal(portal.attempts.length, 2);
			assert(
				JSON.stringify(portal.attempts[1]?.recover) ===
					JSON.stringify(portal.attempts[0]),
			);
		}
		await page.locator("[name=pin]").fill(device.code);
		await pair.click();
		const ended = page.getByRole("heading", { name: "Session ended" });
		if (fault === "unstable") {
			await page.getByText(/Reload this tab to reconnect/).waitFor();
			assert.equal(
				portal.attempts.filter((p) => p.seq === 0).length,
				OWNER_READ_ATTEMPTS,
			);
			assert.equal(
				portal.attempts.filter((p) => p.seq === 1).length,
				OWNER_READ_ATTEMPTS,
			);
			assert.equal(run.approvals(), 0);
			assert.deepEqual(relay.attempts, []);
			assert.deepEqual(errors, []);
			console.log(
				"PASS repeated polling failures stop at the session retry limit without a credential prompt",
			);
			return;
		}
		if (fault === "outage") {
			await ended.waitFor();
			assert.equal(portal.attempts.length, OWNER_READ_ATTEMPTS);
			const first = portal.attempts[0];
			assert(first && first.seq === 0);
			for (const packet of portal.attempts.slice(1))
				assert(JSON.stringify(packet.recover) === JSON.stringify(first));
			assert.deepEqual(relay.attempts, []);
			assert.deepEqual(errors, []);
			console.log(
				"PASS persistent HTTP 503 ended after bounded recovery without dispatch",
			);
			return;
		}
		const approval = page.getByRole("checkbox", { name: "Approve simulation" });
		await approval.waitFor();
		if (fault === "expiry" || fault === "deadline" || fault === "upstream") {
			if (fault === "expiry") {
				now += 1800000;
				await approval.check();
				await page
					.getByRole("button", { name: "Continue", exact: true })
					.click();
			} else {
				if (fault === "upstream") {
					await page.reload();
					await approval.waitFor();
					verifyMissedHandshake(portal.attempts);
				} else
					assert(
						portal.attempts.some(
							(packet) =>
								isJsonObject(packet.recover) &&
								JSON.stringify(packet.recover) ===
									JSON.stringify(portal.handshakes[0]),
						),
					);
				await page.getByRole("button", { name: "Cancel", exact: true }).click();
			}
			await ended.waitFor();
			assert.equal(await outcome(run), "declined");
			assert.equal(run.approvals(), 0);
			assert.equal(device.active(), false);
			assert.equal(await page.evaluate(() => sessionStorage.length), 0);
			assert.deepEqual(relay.attempts, []);
			assert.deepEqual(errors, []);
			console.log(
				fault === "upstream"
					? "PASS pre-processing outage recovered the same handshake for initial pairing and reload"
					: fault === "expiry"
						? "PASS expired session withdrew outstanding form and cleared its ticket"
						: "PASS invalid code refused, dropped response timed out and recovered, cancellation stopped delivery",
			);
			return;
		}
		assert.equal(portal.handshakes.length, 1);
		await page.reload();
		await approval.waitFor();
		assert.equal(portal.handshakes.length, 2);
		assert.equal(run.approvals(), 0);
		await approval.check();
		await page.getByRole("button", { name: "Continue", exact: true }).click();
		const retry = page.getByRole("button", {
			name: "Retry preview",
			exact: true,
		});
		await retry.waitFor();
		assert.equal(run.approvals(), 1);
		assert.deepEqual(relay.attempts, ["preview"]);
		assert.deepEqual(relay.dispatched, []);
		await retry.click();
		await page.getByRole("heading", { name: "Production paused" }).waitFor();
		assert.equal(await page.getByRole("button", { name: /Retry/ }).count(), 0);
		await page
			.getByRole("button", { name: "End session", exact: true })
			.click();
		assert.equal(await outcome(run), "HOBO_OWNER_DELIVERY_UNCERTAIN");
		assert.equal(run.approvals(), 1);
		assert.equal(run.checks(), 3);
		assert.deepEqual(relay.attempts, ["preview", "preview", "production"]);
		assert.deepEqual(relay.dispatched, ["preview", "production"]);
		assert.deepEqual(
			run.reports.filter((entry) => entry.startsWith("paused ")),
			[`paused ${missing}`, "paused HOBO_DEPLOYMENT_UNCONFIRMED"],
		);
		assert(run.reports.includes("failed HOBO_DEPLOYMENT_UNCONFIRMED"));
		assert(device.active());
		portal.verify();
		assert.deepEqual(errors, []);
		console.log(
			"PASS dropped initial and rotated handshakes, form acknowledgement loss, stale replay, one approval",
		);
		console.log(
			"PASS missing binding refused, explicit preview correction, lost production reply, no duplicate dispatch",
		);
	} finally {
		device.close();
		await context.close();
		await Promise.all([portal.server.close(), relay.server.close()]);
	}
}

const args = ["--disable-background-networking", "--disable-dev-shm-usage"];
const browser = await chromium.launch(
	existsSync("/usr/bin/chromium")
		? { args, executablePath: "/usr/bin/chromium" }
		: { args },
);
try {
	for (const fault of [
		"upstream",
		"partial",
		"transport",
		"outage",
		"unstable",
		"expiry",
		"deadline",
	] as const) {
		console.log(`Checking ${fault}`);
		await recoverThroughBrowser(browser, fault);
	}
} finally {
	await browser.close();
}
