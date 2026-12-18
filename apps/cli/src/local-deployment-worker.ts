import { timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import "@hobo-labs/platform-sdk/storage/sqlite/install";
import {
	type LocalDeploymentLaunch,
	LocalDeploymentLaunchSchema,
	type LocalDeploymentReceipt,
	LocalDeploymentReceiptSchema,
} from "./_generated/composition_pb.js";
import { normalizeComponentHostKind } from "./bare-metal-yard.js";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "./json.js";
import {
	clearLocalDeployment,
	LOCAL_DEPLOYMENT_SCHEMA,
} from "./local-deployment.js";
import {
	fingerprintLocalDeployment,
	isLocalDeploymentFingerprint,
	localDeploymentSnapshotDirectory,
} from "./local-deployment-fingerprint.js";
import { staticSiteBindle } from "./static-site-bindle.js";
import { serveProjectOnLocalYard } from "./wasm-host.js";

const token = process.env.HOBO_LOCAL_CONTROL_TOKEN;
delete process.env.HOBO_LOCAL_CONTROL_TOKEN;
let receipt: LocalDeploymentReceipt | undefined;
let closeServe: (() => Promise<void>) | undefined;
let control: Server | undefined;
let closing: Promise<void> | undefined;
let committed = false;
let expiry: ReturnType<typeof setTimeout> | undefined;
let awaitingCommit: ReturnType<typeof setTimeout> | undefined;

function stop(reason: string): Promise<void> {
	if (closing) return closing;
	closing = (async () => {
		if (expiry) clearTimeout(expiry);
		if (awaitingCommit) clearTimeout(awaitingCommit);
		await closeServe?.();
		if (receipt) await clearLocalDeployment(receipt, reason);
	})();
	return closing;
}

function authorize(value: string | undefined): boolean {
	if (!token || !value) return false;
	const expected = Buffer.from(`Bearer ${token}`);
	const actual = Buffer.from(value);
	return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function isSecretMap(
	value: JsonValue | undefined,
): value is Record<string, string> {
	return isJsonObject(value) && Object.values(value).every(isJsonString);
}

function approvedLocalContainers(
	message: JsonObject,
	launch: LocalDeploymentLaunch,
) {
	const digest = message.localContainerDigest;
	const secrets = message.localContainerSecrets;
	if (digest === undefined && secrets === undefined) return undefined;
	if (
		launch.componentHost !== "oci" ||
		!isJsonString(digest) ||
		!isLocalDeploymentFingerprint(digest) ||
		!isSecretMap(secrets)
	)
		throw new Error("Invalid local container deployment approval");
	return {
		digest,
		projectDir: launch.projectDir,
		workloadDigest: launch.contentFingerprint,
		secrets,
	};
}

async function checkServing(check?: () => Promise<boolean>): Promise<boolean> {
	if (!check) return true;
	try {
		return await check();
	} catch {
		return false;
	}
}

process.on("message", (message) => {
	if (!isJsonObject(message)) return;
	if (message.type === "committed") {
		committed = true;
		if (awaitingCommit) clearTimeout(awaitingCommit);
		if (receipt?.expiresAt)
			expiry = setTimeout(
				() => {
					void stop("expired").then(
						() => {
							control?.close();
							process.exit(0);
						},
						() => process.exit(1),
					);
				},
				Math.max(0, Date.parse(receipt.expiresAt) - Date.now()),
			);
		return;
	}
	if (
		message.type !== "start" ||
		!isJsonObject(message.launch) ||
		receipt ||
		closeServe
	)
		return;
	const rawLaunch = message.launch;
	void (async () => {
		if (!token) throw new Error("Local control authority is missing");
		const launch = fromJson(LocalDeploymentLaunchSchema, rawLaunch);
		if (!isLocalDeploymentFingerprint(launch.contentFingerprint))
			throw new Error("Approved local deployment snapshot is unavailable");
		const executionProjectDir = localDeploymentSnapshotDirectory(
			launch.projectDir,
			launch.contentFingerprint,
		);
		if (
			(await fingerprintLocalDeployment(
				executionProjectDir,
				launch.hoboHome,
			)) !== launch.contentFingerprint
		)
			throw new Error("Approved local deployment snapshot is unavailable");
		const localContainers = approvedLocalContainers(message, launch);
		const localContainerDigest = localContainers?.digest;
		const site =
			message.staticSite === true
				? await staticSiteBindle(
						launch.projectDir,
						executionProjectDir,
						launch.hoboHome,
						launch.contentFingerprint,
					)
				: undefined;
		if (
			site &&
			(localContainers ||
				launch.componentHost !== "local" ||
				launch.bindleName !== site.definition.name)
		)
			throw new Error("Static site does not match approved local placement.");
		const served = await serveProjectOnLocalYard({
			...(site && { definition: site.definition }),
			projectDir: executionProjectDir,
			...(localContainers && { localContainers }),
			hoboHome: launch.hoboHome,
			componentHost: normalizeComponentHostKind(launch.componentHost),
			port: launch.port,
		});
		closeServe = served.close;
		const check = site ? () => site.check(served.primaryUrl) : served.check;
		if (site && (served.probe.status !== 200 || !(await checkServing(check))))
			throw new Error("Static site did not serve the approved index.html.");
		if (localContainers && !served.check)
			throw new Error("Local container readiness check is missing");
		if (served.probe.status < 100 || served.probe.status >= 500)
			throw new Error(
				`Local HTTP server failed its readiness probe (HTTP ${served.probe.status})`,
			);
		control = createServer((request, response) => {
			if (!authorize(request.headers.authorization)) {
				response.writeHead(401).end();
				return;
			}
			if (!receipt) {
				response.writeHead(404).end();
				return;
			}
			const path = `/lease/${launch.leaseId}`;
			const identity = {
				leaseId: receipt.leaseId,
				pid: receipt.pid,
				primaryUrl: receipt.primaryUrl,
				projectDir: receipt.projectDir,
			};
			if (request.method === "GET" && request.url === path && !closing) {
				const expected = request.headers["x-hobo-local-container-digest"];
				if (expected !== undefined && expected !== localContainerDigest) {
					response.writeHead(409).end();
					return;
				}
				void checkServing(check).then((healthy) => {
					if (!healthy || closing) {
						response.writeHead(503).end();
						return;
					}
					response
						.writeHead(200, { "content-type": "application/json" })
						.end(JSON.stringify({ ...identity, localContainerDigest }));
				});
				return;
			}
			if (request.method !== "POST" || request.url !== `${path}/shutdown`) {
				response.writeHead(404).end();
				return;
			}
			void stop("down").then(
				() => {
					response
						.writeHead(200, { "content-type": "application/json" })
						.end(JSON.stringify(identity));
					control?.close(() => process.exit(0));
				},
				() => {
					response.writeHead(500).end();
				},
			);
		});
		await new Promise<void>((resolve, reject) => {
			control?.once("error", reject);
			control?.listen(0, "127.0.0.1", resolve);
		});
		const address = control.address();
		if (!address || isJsonString(address))
			throw new Error("Local control server did not bind");
		const now = new Date();
		receipt = create(LocalDeploymentReceiptSchema, {
			schemaVersion: LOCAL_DEPLOYMENT_SCHEMA,
			projectDir: launch.projectDir,
			hoboHome: launch.hoboHome,
			pid: process.pid,
			primaryUrl: served.primaryUrl,
			controlUrl: `http://127.0.0.1:${address.port}/lease/${launch.leaseId}`,
			leaseId: launch.leaseId,
			contentFingerprint: launch.contentFingerprint,
			startedAt: now.toISOString(),
			bindleName: launch.bindleName,
			componentHost: launch.componentHost,
			brokerId: launch.brokerId,
			campId: launch.campId,
			providerId: launch.providerId,
			port: Number(new URL(served.primaryUrl).port),
			probeStatus: served.probe.status,
			expiresAt:
				launch.ttlSeconds > 0
					? new Date(now.getTime() + launch.ttlSeconds * 1000).toISOString()
					: "",
		});
		awaitingCommit = setTimeout(() => {
			if (!committed)
				void stop("startup-abandoned").finally(() => process.exit(1));
		}, 30_000);
		process.send?.({
			type: "ready",
			receipt: toJson(LocalDeploymentReceiptSchema, receipt),
		});
	})().catch(async (error) => {
		process.send?.({
			type: "error",
			message:
				message.localContainerSecrets !== undefined
					? "Local container deployment failed. Run hobo doctor to check local hosting."
					: error instanceof Error
						? error.message
						: String(error),
		});
		await stop("startup-failed").catch(() => undefined);
		process.exit(1);
	});
});
process.on("disconnect", () => {
	if (!committed) void stop("startup-abandoned").finally(() => process.exit(1));
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.once(signal, () => {
		void stop("signal").then(
			() => {
				control?.close();
				process.exit(0);
			},
			() => process.exit(1),
		);
	});
