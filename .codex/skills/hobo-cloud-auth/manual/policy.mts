import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { next } from "../scripts/route.mts";

const remote = {
	flow: "relay-mcp",
	cloudWeb: true,
	auth: "callback-unreachable",
};
const port = 4311;
const portal = {
	protocol: "http",
	port,
	url: "https://station--4311--preview.chatgpt.site/",
};
const current = {
	environment_id: "sandbox",
	observations_current: true,
	portals: [portal],
};
const unexpected = async () => assert.fail("unexpected port probe");

test("a setup-only relay takes the read-only diagnostic even with a configured preview", async () => {
	const decision = await next(
		{ ...remote, auth: "setup-only", status: current, port },
		unexpected,
	);
	assert.deepEqual(decision, { action: "relay_preflight" });
	assert.equal(
		(
			await next(
				{ ...remote, auth: "setup-only", afterLogin: true },
				unexpected,
			)
		).action,
		"stop",
	);
});

test("only a failed browser return in the right context can reach discovery", async () => {
	for (const cloudWeb of [false, true])
		for (const flow of [
			"device",
			"fleet",
			"relay-mcp",
			"owner-store",
			"loopback",
		]) {
			for (const auth of [
				"verified",
				"unavailable",
				"setup-only",
				"declined",
				"failed",
				"callback-unreachable",
			]) {
				const { action } = await next({ flow, cloudWeb, auth }, unexpected);
				const eligible =
					cloudWeb && flow === "relay-mcp" && auth === "callback-unreachable";
				assert.equal(action === "environment_status", eligible);
				assert.equal(action === "done", auth === "verified");
				assert.equal(
					action === "relay_preflight",
					flow === "relay-mcp" && auth === "setup-only",
				);
			}
		}
	assert.equal(
		(await next({ ...remote, afterLogin: true }, unexpected)).action,
		"stop",
	);
});

test("missing or ambiguous evidence cannot trigger setup or login", async () => {
	const invalid = [
		null,
		{},
		{ ...current, observations_current: false },
		{ ...current, portals: null },
		{ ...current, portals: [], portals_error: "unavailable" },
		{ ...current, portals: [portal, portal] },
		{ ...current, environment_id: "previous" },
		...[
			"",
			"http://station--4311--preview.chatgpt.site/",
			portal.url + "callback",
			portal.url + "?extra",
			portal.url.replace("4311", "4000"),
			portal.url.replace("site/", "site.example/"),
			"https://example.org/",
		].map((url) => ({ ...current, portals: [{ ...portal, url }] })),
	];
	for (const status of invalid) {
		const step = { ...remote, environmentId: "sandbox", status };
		assert.equal((await next(step, unexpected)).action, "environment_status");
		assert.equal(
			(await next({ ...step, refreshed: true }, unexpected)).action,
			"status_unknown",
		);
	}
});

test("honor a selected port, then use the new portal after the owner applies it", async () => {
	const step = { ...remote, port, status: { ...current, portals: [] } };
	const free = async (p: number) => p === port;
	assert.deepEqual(await next(step, free), { action: "show_setup", port });
	assert.deepEqual(await next({ ...step, auth: "verified" }, unexpected), {
		action: "done",
	});
	const plan = await next({ ...step, status: current }, free);
	assert.equal(plan.action, "preview_login");
	assert.equal(plan.port, port);
	assert.deepEqual(plan.args, [
		"mcp",
		"login",
		"hobo-relay",
		"--oauth-client-registration",
		"dcr",
		"-c",
		"mcp_oauth_callback_port=4311",
		"-c",
		'mcp_oauth_callback_url="https://station--4311--preview.chatgpt.site/callback"',
	]);
	assert.equal(
		(await next({ ...step, port: 8080 }, unexpected)).action,
		"choose_port",
	);
});

test("a busy port is preserved, including when another configured port can serve the callback", async () => {
	await using listener = createServer();
	listener.listen(0, "0.0.0.0");
	await once(listener, "listening");
	const address = listener.address();
	assert(address instanceof Object);
	const busy = {
		...portal,
		port: address.port,
		url: portal.url.replace("4311", String(address.port)),
	};
	const step = { ...remote, status: { ...current, portals: [busy] } };
	assert.deepEqual(await next(step), { action: "choose_port" });
	assert(listener.listening);
	const alternate = await next(
		{ ...step, status: { ...current, portals: [busy, portal] } },
		async (p) => p === port,
	);
	assert.equal(alternate.port, port);
	assert.equal(alternate.action, "preview_login");
});

test("the documented stdin command returns only the next action and hides malformed input", () => {
	const path = fileURLToPath(new URL("../scripts/route.mts", import.meta.url));
	const invoke = (input: string) =>
		spawnSync(process.execPath, [path], {
			input,
			encoding: "utf8",
			timeout: 5000,
			env: {},
		});
	const probe = invoke(JSON.stringify({ flow: "relay-mcp", cloudWeb: true }));
	assert.equal(probe.status, 0);
	assert.deepEqual(JSON.parse(probe.stdout), { action: "auth_check" });
	for (const invalid of [
		"invalid-private-input",
		JSON.stringify({ ...remote, unrelated: "private-input" }),
	]) {
		const result = invoke(invalid);
		assert.equal(result.status, 1);
		assert.deepEqual(JSON.parse(result.stdout), { action: "invalid" });
		assert.equal(result.stderr, "");
	}
});
