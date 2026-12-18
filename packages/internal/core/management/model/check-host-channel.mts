import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@hobo/core/sqlite";
import { hostPact } from "../contracts/pacts/host-heartbeat.pact.mts";
import { HostController, inspectLocalHost } from "../dist/operations.js";

function credentials(role: string) {
	const bundle = execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:prime256v1",
			"-nodes",
			"-keyout",
			"-",
			"-out",
			"-",
			"-days",
			"1",
			"-subj",
			`/CN=${role}`,
			"-addext",
			"subjectAltName=IP:127.0.0.1",
		],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
	);
	const cert = new X509Certificate(
		bundle.slice(bundle.indexOf("-----BEGIN CERTIFICATE-----")),
	);
	return {
		cert: cert.toString(),
		key: bundle,
		fingerprint: cert.fingerprint256,
	};
}
const cert = credentials("controller"),
	peer = credentials("host");
const client = { ...peer, ca: cert.cert },
	server = { ...cert, ca: peer.cert };
const folder = mkdtempSync(join(tmpdir(), "host-contention-"));
const path = join(folder, "host.db");
const db = openSqlite(path);
db.exec("PRAGMA busy_timeout=0");
const scope = { principal: "operator", tenant: "test", host: "owned" };
let approved = "",
	clock = Date.now(),
	mapped = scope;
const controller = new HostController(
	db,
	(actor, request) =>
		actor.tenant === scope.tenant && request.digest === approved,
	() => clock,
);
const endpoint = controller.endpoint(server, (identity) =>
	identity.fingerprint256 === peer.fingerprint ? mapped : undefined,
);
const sample = inspectLocalHost(tmpdir(), false);
function act(action: "enroll" | "reconnect" | "revoke") {
	const review = controller.review(scope, action, sample, sample);
	approved = review.digest;
	return controller.change(scope, review, sample, sample);
}
try {
	endpoint.listen(0, "127.0.0.1");
	await once(endpoint, "listening");
	const address = endpoint.address();
	assert.ok(address);
	const { port } = Object(address);
	assert(Number.isSafeInteger(port));
	const url = new URL(`https://127.0.0.1:${port}`);
	const denied = Reflect.construct(HostController, [db, async () => false]);
	const plan = controller.review(scope, "enroll", sample, sample);
	assert.throws(() => denied.change(scope, plan, sample, sample), /approval/);
	assert.equal(controller.status(scope).state, "absent");
	const first = act("enroll");
	assert.ok(first);
	const observations: number[] = [];
	endpoint.on("request", (req, res) => {
		assert.equal(req.method, hostPact.request.method);
		assert.equal(req.url, hostPact.request.path);
		assert.equal(req.headers["content-type"], hostPact.request.contentType);
		res.on("finish", () => observations.push(res.statusCode));
	});
	const beat = HostController.sendHeartbeat;
	assert.equal(controller.status(scope).automation, "unavailable");
	assert.equal(await beat(client, url, first), "accepted");
	const last = controller.status(scope).lastSeen;
	const writer = openSqlite(path);
	try {
		writer.exec("BEGIN IMMEDIATE");
		assert.equal(await beat(client, url, first), "unavailable");
		assert.equal(controller.status(scope).lastSeen, last);
		writer.exec("ROLLBACK");
	} finally {
		writer.close();
	}
	assert.equal(await beat(client, url, first), "accepted");
	clock += 31000;
	for (const key of ["tenant", "principal", "host"] as const) {
		mapped = { ...scope, [key]: "different" };
		assert.equal(await beat(client, url, first), "refused");
		assert.equal(controller.status(scope).lastSeen, last);
	}
	mapped = scope;
	assert.equal(
		await beat({ ...client, ca: peer.cert }, url, first),
		"unavailable",
	);
	assert.equal(controller.status(scope).automation, "unavailable");
	const next = act("reconnect");
	assert.ok(next);
	assert.equal(controller.status(scope).automation, "unavailable");
	assert.equal(await beat(client, url, first), "refused");
	assert.equal(await beat(client, url, next), "accepted");
	act("revoke");
	assert.equal(await beat(client, url, next), "refused");
	assert.equal(controller.status(scope).state, "revoked");
	assert.deepEqual(
		observations,
		hostPact.interactions.map((i) => i.status),
	);
	clock = Date.now();
	const renewed = act("enroll");
	assert.ok(renewed);
	const stop = new AbortController();
	const ack = once(endpoint, "request", { signal: AbortSignal.timeout(12000) });
	const running = HostController.maintainHeartbeat(
		client,
		url,
		renewed,
		stop.signal,
	);
	try {
		const [, response] = await ack;
		if (!response.writableFinished)
			await once(response, "finish", { signal: AbortSignal.timeout(6000) });
		assert.equal(controller.status(scope).automation, "available");
	} finally {
		stop.abort();
	}
	assert.equal(await running, "stopped");
	act("revoke");
	assert.equal(
		await HostController.maintainHeartbeat(
			client,
			url,
			renewed,
			new AbortController().signal,
		),
		"refused",
	);
	await new Promise<void>((resolve) => endpoint.close(() => resolve()));
	assert.equal(await beat(client, url, next), "unavailable");
} finally {
	endpoint.closeAllConnections();
	if (endpoint.listening) endpoint.close();
	db.close();
	rmSync(folder, { recursive: true, force: true });
}
const program = readFileSync(
	new URL("./host-lease.smt2", import.meta.url),
	"utf8",
);
function results(input: string) {
	const [witness, ...checks] = execFileSync("z3", ["-in"], {
		input,
		encoding: "utf8",
		timeout: 30000,
	})
		.trim()
		.split(/\s+/u);
	assert.equal(witness, "sat");
	assert.equal(checks.length, 10);
	assert(checks.every((outcome) => ["sat", "unsat"].includes(outcome)));
	return checks;
}
assert(results(program).every((r) => r === "unsat"));
const changes = [
	["(or retired (>= observed expires))", "retired"],
	["(or retired (>= observed expires))", "(>= observed expires)"],
	["(and sameLease (not latched)", "(and true (not latched)"],
	["(= authority 1)", "(not (= authority 0))"],
	["(ite busy 503", "(ite busy 403"],
	["(not refused)", "true"],
	["(not stopped)", "true"],
	["(> left 0)", "true"],
	["(<= left 300000)", "true"],
	["(< left waitMs) left", "false left"],
	["(ite accepted 1000", "(ite accepted 2000"],
	["15000) 15000 (* 2 retry)", "15000) 30000 (* 2 retry)"],
	["sameHost (<= issued now)", "true (<= issued now)"],
	["(<= issued now)", "true"],
	["(>= seen 0)", "true"],
	["(<= (- now seen) 30000)", "true"],
	["sameScope (= presented g)", "true (= presented g)"],
	["(= presented g)", "true"],
	["(not r)", "true"],
	["(< now expires)", "true"],
	["(<= lastSeen now)", "true"],
	["owner approved sameDigest", "true approved sameDigest"],
	["owner approved sameDigest", "owner true sameDigest"],
	["owner approved sameDigest", "owner approved true"],
	["(= revision generation)", "true"],
] as const;
for (const [guard, mutation] of changes) {
	assert(results(program.replace(guard, mutation)).includes("sat"), guard);
}
console.log(
	"Authenticated loopback, three identity mismatches, untrusted server, disconnect, reconnect and revoke verified. Ten obligations and twenty-five faults checked. Denied async approval and retried after a writer lock.",
);
