import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as https from "node:https";
import { probeOwnedIngress } from "../dist/operations.js";

const name = "store.hobo.test";
const bundles = execFileSync(
	"openssl",
	[
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		"-",
		"-out",
		"-",
		"-days",
		"1",
		"-subj",
		`/CN=${name}`,
		"-addext",
		`subjectAltName=DNS:${name}`,
	],
	{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
);
const cert = bundles.slice(bundles.indexOf("-----BEGIN CERTIFICATE-----"));
const expectedSha256 = createHash("sha256").update("ok").digest("hex");
const server = https.createServer({ key: bundles, cert }, (req, res) => {
	res.writeHead(req.headers.host === name ? 200 : 400).end("ok");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
	const { port } = Object(server.address());
	assert(Number.isSafeInteger(port));
	const addr = { address: "127.0.0.1", port, expectedSha256, ca: cert };
	assert(await probeOwnedIngress(name, addr));
	assert.equal(await probeOwnedIngress("wrong.hobo.test", addr), false);
	assert.equal(
		await probeOwnedIngress(name, { ...addr, expectedSha256: "a".repeat(64) }),
		false,
	);
	assert.equal(
		await probeOwnedIngress(name, { ...addr, ca: undefined }),
		false,
	);
	console.log(
		"OK response digest and TLS hostname matched. Wrong host, response and untrusted certificate refused.",
	);
} finally {
	await new Promise((resolve) => server.close(resolve));
	console.log("test route removed");
}
