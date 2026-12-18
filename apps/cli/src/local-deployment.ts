import { fork } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { create, fromJson, toJson } from "@bufbuild/protobuf";
import {
	type CommandModule,
	deploymentIdFor,
	hasHostingCustody,
	type YardRuntime,
} from "@hobo/commands";
import { collectStream } from "@hobo/control-plane";
import { createRuntimeLocalEventStore } from "@hobo-labs/platform-sdk/runtimes/local";
import {
	type LocalDeploymentLaunch,
	LocalDeploymentLaunchSchema,
	LocalDeploymentLifecycleEventSchema,
	type LocalDeploymentReceipt,
	LocalDeploymentReceiptSchema,
} from "./_generated/composition_pb.js";
import { isJsonObject, isJsonString } from "./json.js";
import {
	fingerprintLocalDeployment,
	isLocalDeploymentFingerprint,
	materializeLocalDeploymentSnapshot,
} from "./local-deployment-fingerprint.js";
import { acquireLocalDeploymentLock } from "./local-deployment-lock.js";
import { outputSelectionRefusal } from "./static-site.js";
import { typescriptLoaderFile } from "./typescript-loader-file.js";

const RECEIPT_FILE = "local-deployment.json";
const TOKEN_FILE = "local-deployment.token";
export const LOCAL_DEPLOYMENT_SCHEMA = "hobo.local-deployment/v1";

function directory(projectDir: string) {
	return join(resolve(projectDir), ".hobo");
}

async function atomicPrivateFile(path: string, value: string) {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, value, { mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

export async function readLocalDeployment(
	projectDir: string,
): Promise<LocalDeploymentReceipt | undefined> {
	const path = join(directory(projectDir), RECEIPT_FILE);
	if (!existsSync(path)) return undefined;
	const receipt = fromJson(
		LocalDeploymentReceiptSchema,
		JSON.parse(await readFile(path, "utf8")),
	);
	const control = new URL(receipt.controlUrl);
	if (
		receipt.schemaVersion !== LOCAL_DEPLOYMENT_SCHEMA ||
		receipt.projectDir !== resolve(projectDir) ||
		!receipt.leaseId ||
		receipt.pid <= 0 ||
		control.protocol !== "http:" ||
		control.hostname !== "127.0.0.1" ||
		control.pathname !== `/lease/${receipt.leaseId}` ||
		control.username ||
		control.password ||
		control.search ||
		control.hash
	)
		throw new Error("Invalid local deployment receipt");
	return receipt;
}

async function controlRequest(
	receipt: LocalDeploymentReceipt,
	options: {
		readonly shutdown?: boolean;
		readonly replacing?: boolean;
		readonly localContainerDigest?: string;
	} = {},
): Promise<void> {
	const { shutdown, localContainerDigest } = options;
	const token = await readFile(
		join(directory(receipt.projectDir), TOKEN_FILE),
		"utf8",
	);
	const response = await fetch(
		`${receipt.controlUrl}${shutdown ? "/shutdown" : ""}`,
		{
			method: shutdown ? "POST" : "GET",
			headers: {
				authorization: `Bearer ${token}`,
				...(localContainerDigest && {
					"x-hobo-local-container-digest": localContainerDigest,
				}),
			},
			redirect: "error",
			signal: AbortSignal.timeout(
				shutdown && receipt.componentHost === "oci" ? 90_000 : 15_000,
			),
		},
	);
	if (!response.ok)
		throw new Error(
			`Local deployment control failed (HTTP ${response.status})`,
		);
	const body: unknown = await response.json();
	if (
		!isJsonObject(body) ||
		body.leaseId !== receipt.leaseId ||
		body.pid !== receipt.pid ||
		body.primaryUrl !== receipt.primaryUrl ||
		body.projectDir !== receipt.projectDir
	)
		throw new Error(
			"Local deployment control identity did not match its receipt",
		);
	if (
		!shutdown &&
		!options.replacing &&
		body.localContainerDigest !== localContainerDigest
	)
		throw new Error(
			"Local container deployment changed. Run hobo down before changing targets.",
		);
}

export async function recordLocalDeployment(
	receipt: LocalDeploymentReceipt,
	event: "deployment.LocalStarted" | "deployment.LocalStopped",
	reason: string,
) {
	const store = createRuntimeLocalEventStore({
		dataDir: join(directory(receipt.projectDir), "local-deployment-events"),
	});
	try {
		const stream = `local:${createHash("sha256").update(receipt.projectDir).digest("hex")}`;
		const history = await collectStream(store, stream);
		const value = toJson(
			LocalDeploymentLifecycleEventSchema,
			create(LocalDeploymentLifecycleEventSchema, { receipt, reason }),
		);
		if (!isJsonObject(value))
			throw new Error("Local deployment receipt serialization failed");
		await store.append(stream, [{ type: event, data: value }], {
			expectedSeq: history.at(-1)?.seq ?? 0,
			actor: { kind: "service", id: "hobo.local-deployment" },
			tenant: "local",
		});
	} finally {
		store.close();
	}
}

export async function clearLocalDeployment(
	receipt: LocalDeploymentReceipt,
	reason: string,
) {
	const current = await readLocalDeployment(receipt.projectDir);
	if (current?.leaseId !== receipt.leaseId) return;
	await recordLocalDeployment(receipt, "deployment.LocalStopped", reason);
	await rm(join(directory(receipt.projectDir), RECEIPT_FILE), { force: true });
	await rm(join(directory(receipt.projectDir), TOKEN_FILE), { force: true });
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH")
			return false;
		throw error;
	}
}

export async function startLocalDeployment(
	input: Omit<
		LocalDeploymentLaunch,
		"$typeName" | "$unknown" | "leaseId" | "contentFingerprint"
	> & {
		readonly expectedContentFingerprint?: string;
		readonly staticSite?: boolean;
		readonly expectedLeaseId?: string | null;
		readonly localContainerDigest?: string;
		readonly localContainerSecrets?: Record<string, string>;
	},
): Promise<{ receipt: LocalDeploymentReceipt; reused: boolean }> {
	const {
		expectedContentFingerprint,
		expectedLeaseId,
		staticSite,
		localContainerDigest,
		localContainerSecrets,
		...launch
	} = input;
	if (
		localContainerDigest !== undefined ||
		localContainerSecrets !== undefined
	) {
		if (
			localContainerDigest === undefined ||
			!isLocalDeploymentFingerprint(localContainerDigest) ||
			launch.componentHost !== "oci" ||
			!expectedContentFingerprint ||
			!localContainerSecrets
		)
			throw new Error("Invalid local container deployment approval");
	}
	const approval =
		localContainerDigest === undefined ? {} : { localContainerDigest };
	const projectDir = resolve(launch.projectDir);
	const hoboHome = resolve(launch.hoboHome);
	const dir = directory(projectDir);
	await mkdir(dir, { recursive: true });
	const releaseLock = acquireLocalDeploymentLock(dir);
	try {
		const contentFingerprint = await fingerprintLocalDeployment(
			projectDir,
			hoboHome,
		);
		if (
			expectedContentFingerprint !== undefined &&
			expectedContentFingerprint !== contentFingerprint
		)
			throw new Error("Local project inputs changed before worker startup");
		const executionProjectDir = await materializeLocalDeploymentSnapshot(
			projectDir,
			hoboHome,
			contentFingerprint,
		);
		const existing = await readLocalDeployment(projectDir);
		if (
			existing &&
			expectedLeaseId !== undefined &&
			existing.leaseId !== expectedLeaseId
		)
			throw new Error(
				"This project already has a deployment owned by a different lease",
			);
		if (existing) {
			let healthy = false;
			try {
				await controlRequest(
					existing,
					existing.contentFingerprint === contentFingerprint
						? approval
						: { replacing: true },
				);
				healthy = true;
			} catch (error) {
				if (processAlive(existing.pid)) throw error;
				await clearLocalDeployment(existing, "process-exited");
			}
			if (healthy) {
				const bindings = [
					"componentHost",
					"campId",
					"providerId",
					"brokerId",
					"bindleName",
				] as const;
				const changed = bindings.filter((key) => existing[key] !== launch[key]);
				if (changed.length > 0 || existing.hoboHome !== hoboHome)
					throw new Error(
						`An existing deployment uses different placement bindings (${changed.length > 0 ? changed.join(", ") : "hoboHome"}); run hobo down before changing targets`,
					);
				if (launch.ttlSeconds > 0 && !existing.expiresAt)
					throw new Error(
						"An existing permanent deployment must be stopped before requesting a temporary lease",
					);
				if (existing.contentFingerprint === contentFingerprint) {
					if (
						expectedContentFingerprint !== undefined &&
						(await fingerprintLocalDeployment(projectDir, hoboHome)) !==
							expectedContentFingerprint
					)
						throw new Error("Local project inputs changed before worker reuse");
					return { receipt: existing, reused: true };
				}
				if (
					expectedContentFingerprint !== undefined &&
					(await fingerprintLocalDeployment(projectDir, hoboHome)) !==
						expectedContentFingerprint
				)
					throw new Error(
						"Local project inputs changed before worker replacement",
					);
				await controlRequest(existing, { shutdown: true });
			}
		}
		const token = randomBytes(32).toString("base64url");
		const config = create(LocalDeploymentLaunchSchema, {
			...launch,
			projectDir,
			hoboHome,
			leaseId: randomUUID(),
			contentFingerprint,
		});
		const js = new URL("./local-deployment-worker.js", import.meta.url);
		const worker = existsSync(fileURLToPath(js))
			? js
			: new URL("./local-deployment-worker.ts", import.meta.url);
		const child = fork(worker, [], {
			cwd: executionProjectDir,
			detached: true,
			stdio: ["ignore", "ignore", "ignore", "ipc"],
			execArgv: ["--import", typescriptLoaderFile()],
			env: { ...process.env, HOBO_LOCAL_CONTROL_TOKEN: token },
		});
		try {
			const receipt = await new Promise<LocalDeploymentReceipt>(
				(resolveReady, reject) => {
					const timer = setTimeout(
						() =>
							reject(
								new Error(
									"Local deployment did not become ready before the startup deadline",
								),
							),
						localContainerDigest ? 360_000 : 120_000,
					);
					const finish = () => clearTimeout(timer);
					child.once("error", (error) => {
						finish();
						reject(error);
					});
					child.once("exit", (code, signal) => {
						finish();
						reject(
							new Error(
								`Local deployment exited before readiness (${code ?? signal})`,
							),
						);
					});
					child.on("message", (message) => {
						if (!isJsonObject(message)) return;
						if (message.type === "error") {
							finish();
							reject(
								new Error(
									isJsonString(message.message)
										? message.message
										: "Local deployment failed",
								),
							);
							return;
						}
						if (message.type !== "ready" || !isJsonObject(message.receipt))
							return;
						try {
							const result = fromJson(
								LocalDeploymentReceiptSchema,
								message.receipt,
							);
							if (
								result.leaseId !== config.leaseId ||
								result.pid !== child.pid ||
								result.projectDir !== projectDir ||
								result.contentFingerprint !== contentFingerprint
							)
								throw new Error("Worker readiness identity mismatch");
							finish();
							resolveReady(result);
						} catch (error) {
							finish();
							reject(error);
						}
					});
					child.send({
						type: "start",
						launch: toJson(LocalDeploymentLaunchSchema, config),
						...approval,
						staticSite,
						localContainerSecrets,
					});
				},
			);
			await atomicPrivateFile(join(dir, TOKEN_FILE), token);
			await atomicPrivateFile(
				join(dir, RECEIPT_FILE),
				JSON.stringify(toJson(LocalDeploymentReceiptSchema, receipt)),
			);
			await recordLocalDeployment(receipt, "deployment.LocalStarted", "up");
			await controlRequest(receipt, approval);
			child.send({ type: "committed" });
			child.disconnect();
			child.unref();
			return { receipt, reused: false };
		} catch (error) {
			child.kill("SIGTERM");
			throw error;
		}
	} finally {
		releaseLock();
	}
}

export async function stopLocalDeploymentLease(
	projectDir: string,
	leaseId: string,
): Promise<void> {
	const current = await readLocalDeployment(projectDir);
	if (!current || current.leaseId !== leaseId) return;
	try {
		await controlRequest(current, { shutdown: true });
	} catch (error) {
		if (processAlive(current.pid)) throw error;
		await clearLocalDeployment(current, "process-exited");
	}
}

export function createLocalDeploymentDownCommand(
	store: YardRuntime["store"],
	yardDown?: CommandModule,
): CommandModule {
	return {
		implemented: true,
		async run(input) {
			const projectDir = input.context.projectDir ?? input.context.cwd;
			const selection = outputSelectionRefusal(input.context.cwd, projectDir);
			if (selection) return selection;
			const receipt = await readLocalDeployment(projectDir);
			const deploymentId = deploymentIdFor(projectDir);
			const recorded = hasHostingCustody(
				await collectStream(store, `deployment:${deploymentId}`),
			);
			if (recorded) {
				if (yardDown && !receipt) {
					const result = await yardDown.run(input);
					if (result.code !== "HOBO_CLI_STUB") return result;
				}
				return {
					ok: false,
					status: "needs-human",
					code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
					message: receipt
						? "The Yard has a budgeted deployment and this project also records a local process."
						: "This deployment has recorded hosting custody and requires its owning supervisor.",
					remediation: [
						"Reconnect the hosting supervisor with the original project manifest and verify the recorded resources before teardown.",
					],
					data: {
						command: "down",
						deploymentId,
						localLeaseId: receipt?.leaseId,
					},
				};
			}
			if (!receipt)
				return yardDown
					? yardDown.run(input)
					: {
							ok: true,
							status: "not_deployed",
							code: "HOBO_OK",
							message: "No local deployment is running",
							data: { command: "down" },
						};
			if (input.flags.whatIf)
				return {
					ok: true,
					status: "ok",
					code: "HOBO_OK",
					message: `hobo down --what-if would stop local deployment ${receipt.bindleName}`,
					data: {
						command: "down",
						whatIf: true,
						deploymentId: receipt.leaseId,
						wouldDestroy: [receipt.bindleName],
					},
				};
			await stopLocalDeploymentLease(projectDir, receipt.leaseId);
			return {
				ok: true,
				status: "destroyed",
				code: "HOBO_OK",
				message: `Stopped local deployment ${receipt.bindleName}`,
				data: {
					command: "down",
					deploymentId: receipt.leaseId,
					primaryUrl: receipt.primaryUrl,
				},
			};
		},
	};
}
