import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isJsonString } from "../src/json.js";
import {
	LOCAL_DEPLOYMENT_SCHEMA,
	startLocalDeployment,
	stopLocalDeploymentLease,
} from "../src/local-deployment.js";
import { fingerprintLocalDeployment } from "../src/local-deployment-fingerprint.js";

it("reuses only a healthy matching local container lease and permits shutdown while unhealthy", async () => {
	const projectDir = await mkdtemp(join(tmpdir(), "hobo-container-lease-"));
	const hoboHome = join(projectDir, "home");
	const digest = `sha256:${"a".repeat(64)}`;
	const identity = {
		leaseId: "fixture-lease",
		pid: process.pid,
		projectDir,
		primaryUrl: "http://127.0.0.1:8080",
	};
	const path = `/lease/${identity.leaseId}`;
	let reported: string | undefined;
	let healthy = true;
	let stopped = false;
	const control = createServer((request, response) => {
		if (request.headers.authorization !== "Bearer fixture-token") {
			response.writeHead(401).end();
			return;
		}
		if (request.method === "POST" && request.url === `${path}/shutdown`) {
			stopped = true;
			response.end(JSON.stringify(identity));
			return;
		}
		if (
			request.method !== "GET" ||
			request.url !== path ||
			request.headers["x-hobo-local-container-digest"] !== digest
		) {
			response.writeHead(400).end();
			return;
		}
		if (!healthy) {
			response.writeHead(503).end();
			return;
		}
		response.end(
			JSON.stringify({ ...identity, localContainerDigest: reported }),
		);
	});
	try {
		control.listen(0, "127.0.0.1");
		await once(control, "listening");
		const address = control.address();
		if (!address || isJsonString(address))
			throw new Error("Missing fixture address");
		const dir = join(projectDir, ".hobo");
		await mkdir(dir);
		const contentFingerprint = await fingerprintLocalDeployment(
			projectDir,
			hoboHome,
		);
		const bindings = {
			hoboHome,
			componentHost: "oci",
			bindleName: "sample",
			brokerId: "broker:local",
			campId: "camp:local",
			providerId: "@hobo/provider-local-host",
			port: 8080,
		};
		await writeFile(join(dir, "local-deployment.token"), "fixture-token", {
			mode: 0o600,
		});
		await writeFile(
			join(dir, "local-deployment.json"),
			JSON.stringify({
				...identity,
				...bindings,
				schemaVersion: LOCAL_DEPLOYMENT_SCHEMA,
				controlUrl: `http://127.0.0.1:${address.port}${path}`,
				contentFingerprint,
			}),
		);
		const start = () =>
			startLocalDeployment({
				...bindings,
				projectDir,
				ttlSeconds: 0,
				expectedContentFingerprint: contentFingerprint,
				localContainerDigest: digest,
				localContainerSecrets: {},
			});
		await expect(start()).rejects.toThrow("Local container deployment changed");
		reported = `sha256:${"b".repeat(64)}`;
		await expect(start()).rejects.toThrow("Local container deployment changed");
		reported = digest;
		await expect(start()).resolves.toMatchObject({
			reused: true,
			receipt: identity,
		});
		healthy = false;
		await expect(start()).rejects.toThrow("HTTP 503");
		expect(stopped).toBe(false);
		await stopLocalDeploymentLease(projectDir, identity.leaseId);
		expect(stopped).toBe(true);
	} finally {
		control.closeAllConnections();
		control.close();
		await rm(projectDir, { recursive: true, force: true });
	}
});
