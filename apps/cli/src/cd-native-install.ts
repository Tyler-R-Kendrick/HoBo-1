import { createPublicKey, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Digest } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import type { OperationRef } from "@hobo/cd-core/reconcile";
import { openSqlite } from "@hobo-labs/core/sqlite";
import { z } from "zod";
import type { updateTarget } from "./cd-desktop.js";
import type { MachineRelease } from "./cd-machine.js";
import {
	type DesktopPlatform,
	nativeOperations,
	nativePlatform,
	permitsUpgrade,
} from "./cd-native-os.js";
import { type DesktopFeedTrust, readDesktopFeed } from "./cd-release-feed.js";
import { identity } from "./cd-release-keys.js";
import { parseJsonValue } from "./json.js";
import { acquireLocalStateLock } from "./local-state-lock.js";
import { createTrustRootVerifier } from "./trust-root.js";

const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u);
const stamp = z.number().safe().int().nonnegative();
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const approved = z.strictObject({
	schema: z.literal("hobo.desktop-install/v1"),
	subject: digest,
	allowed: z.literal(true),
	revoked: z.literal(false),
	issuedAt: stamp,
	expiresAt: stamp,
	proof: z.discriminatedUnion("platform", [
		z.strictObject({
			platform: z.literal("darwin"),
			developerIdInstaller: z.literal(true),
			notarized: z.literal(true),
		}),
		z.strictObject({
			platform: z.literal("win32"),
			authenticode: z.literal("trusted-chain"),
			revocation: z.literal("good"),
		}),
		z.strictObject({
			platform: z.literal("linux"),
			signature: z.enum(["signed-repository", "signed-package"]),
			dependencies: z.literal("satisfied"),
		}),
	]),
});
const saved = z.strictObject({
	operation: digest,
	owner: digest,
	version: z.string().min(1),
	sequence: stamp,
	fence: z.string().regex(/^[1-9][0-9]*$/u),
	boot: name,
	phase: z.enum(["claimed", "submitted", "pending-reboot", "installed"]),
	evidence: digest,
});
type RecordState = z.infer<typeof saved>;
export type DesktopInstallSubject = Readonly<{
	tenant: string;
	owner: string;
	deviceId: string;
	app: string;
	channel: string;
	platform: DesktopPlatform["platform"];
	arch: "x64" | "arm64" | "universal";
	machineArch: DesktopPlatform["arch"];
	vendor: string;
	packageId: string;
	version: string;
	digest: string;
	freight: string;
	sequence: number;
	fence: string;
}>;
export type DesktopInstallationHost = Readonly<{
	deviceId: string;
	stateRoot: string;
	publicKeyPem: string;
	sdkVersion?: string;
	platform?: DesktopPlatform;
	bootId(): Promise<string>;
	authorize(
		subject: DesktopInstallSubject,
		signal: AbortSignal,
	): Promise<Readonly<{ grant: z.infer<typeof approved>; signature: string }>>;
	probe(
		subject: DesktopInstallSubject,
		signal: AbortSignal,
		mode: "launch" | "observe",
	): Promise<
		Readonly<{
			deviceId: string;
			packageId: string;
			version: string;
			launched: boolean;
			healthy: boolean;
			observedAt: number;
		}>
	>;
}>;

async function permission(
	host: DesktopInstallationHost,
	subject: DesktopInstallSubject,
	trust: DesktopFeedTrust,
	signal: AbortSignal,
) {
	const result = await host.authorize(subject, signal);
	const data = approved.safeParse(result.grant);
	const now = trust.now();
	if (
		!data.success ||
		data.data.subject !== identity(subject) ||
		!Number.isSafeInteger(now) ||
		data.data.issuedAt > now ||
		data.data.expiresAt <= now ||
		data.data.proof.platform !== subject.platform ||
		!host.publicKeyPem.startsWith("-----BEGIN PUBLIC KEY-----") ||
		createPublicKey(host.publicKeyPem).asymmetricKeyType !== "ed25519"
	)
		throw new Error("Desktop enrollment or package trust was refused.");
	const evidence = identity(data.data);
	const verifier = createTrustRootVerifier([
		{ id: "desktop-install", publicKeyPem: host.publicKeyPem },
	]);
	if (
		verifier.verify({
			providerId: "desktop-install",
			productDefinitionId: data.data.schema,
			evidenceDigest: evidence,
			signature: result.signature,
		}) !== "valid"
	)
		throw new Error("Invalid desktop package attestation.");
	return evidence;
}

async function regular(path: string) {
	const file = await lstat(path).catch((error) => {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return;
		throw new Error("Unable to verify desktop state.");
	});
	if (file && (!file.isFile() || file.nlink !== 1))
		throw new Error("Unsafe desktop state file.");
	return Boolean(file);
}
function journal(path: string, write: boolean) {
	const db = openSqlite(path, { readOnly: !write });
	try {
		if (write)
			db.exec(
				"PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS installations (slot TEXT PRIMARY KEY, operation TEXT NOT NULL, owner TEXT NOT NULL, version TEXT NOT NULL, sequence INTEGER NOT NULL, fence TEXT NOT NULL, boot TEXT NOT NULL, phase TEXT NOT NULL, evidence TEXT NOT NULL)",
			);
		return {
			close: () => db.close(),
			get(slot: string) {
				const row = db
					.prepare(
						"SELECT operation,owner,version,sequence,fence,boot,phase,evidence FROM installations WHERE slot = ?",
					)
					.get(slot);
				return row ? saved.parse(row) : undefined;
			},
			set(slot: string, state: RecordState) {
				const item = saved.parse(state);
				db.prepare(
					"INSERT OR REPLACE INTO installations (slot,operation,owner,version,sequence,fence,boot,phase,evidence) VALUES (?,?,?,?,?,?,?,?,?)",
				).run(
					slot,
					item.operation,
					item.owner,
					item.version,
					item.sequence,
					item.fence,
					item.boot,
					item.phase,
					item.evidence,
				);
			},
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

export async function observeDesktopInstallation(
	target: z.infer<typeof updateTarget>,
	input: MachineRelease,
	trust: DesktopFeedTrust,
	guard?: () => Promise<void>,
) {
	const host = trust.installation;
	const { packageId, stateRoot, policy } = target;
	if (
		!host ||
		!policy ||
		host.stateRoot !== stateRoot ||
		input.fence <= 0n ||
		(await realpath(stateRoot)) !== stateRoot ||
		(process.platform !== "win32" &&
			((await lstat(stateRoot)).mode & 0o022) !== 0)
	)
		throw new Error(
			"A trusted enrolled desktop and private state directory are required.",
		);
	const machine = host.platform ?? nativePlatform();
	const { platform, arch } = machine;
	const { signal, write } = input;
	const spec = input.app.spec;
	if (
		platform !== spec.platform ||
		(spec.arch !== "universal" && spec.arch !== arch)
	)
		throw new Error("Desktop platform or architecture mismatch.");
	const account = z
		.tuple([z.literal(trust.tenant), z.string().min(1), z.literal(spec.bindle)])
		.safeParse(parseJsonValue(input.owner));
	if (!account.success)
		throw new Error("Desktop owner and enrollment do not match.");
	const read = (persist = false) =>
		readDesktopFeed(
			target,
			stateRoot,
			policy,
			{ ...input, write: write && persist },
			trust,
		);
	const { release, bytes } = await read();
	const extension =
		platform === "darwin" ? "pkg" : platform === "win32" ? "msi" : "deb";
	if (!release.file.endsWith(`.${extension}`))
		return { state: "download-only" } as const;
	const subject = Object.freeze({
		tenant: trust.tenant,
		owner: input.owner,
		deviceId: name.parse(host.deviceId),
		app: release.app,
		channel: release.channel,
		platform,
		arch: release.arch,
		machineArch: arch,
		vendor: release.platformSigner,
		packageId,
		version: release.version,
		digest: release.digest,
		freight: release.freight,
		sequence: release.sequence,
		fence: input.fence.toString(),
	}) satisfies DesktopInstallSubject;
	const operation = identity([release, subject.deviceId, packageId]);
	const slot = identity([subject.deviceId, platform, packageId.toLowerCase()]);
	const owner = identity([
		subject.tenant,
		subject.owner,
		subject.app,
		subject.channel,
	]);
	const os = nativeOperations(
		machine,
		{
			id: packageId,
			version: subject.version,
			vendor: subject.vendor,
			arch: subject.arch,
		},
		signal,
		host.sdkVersion,
	);
	await permission(host, subject, trust, signal);
	const path = join(stateRoot, "native-install.sqlite");
	const lock = join(stateRoot, "update.sqlite");
	await regular(lock);
	if (!(await regular(path)) && !write)
		return { state: "pending", operation } as const;
	const unlock = write ? acquireLocalStateLock(lock) : undefined;
	try {
		const db = journal(path, write);
		try {
			const previous = db.get(slot);
			const boot = name.parse(await host.bootId());
			if (
				previous &&
				(previous.owner !== owner ||
					BigInt(previous.fence) > input.fence ||
					previous.sequence > subject.sequence ||
					(previous.operation !== operation &&
						(previous.phase !== "installed" ||
							previous.sequence === subject.sequence ||
							!permitsUpgrade(previous.version, subject.version))))
			)
				throw new Error(
					"Resolve the previous desktop operation before changing the release.",
				);
			const same = previous?.operation === operation;
			if (
				same &&
				(previous.phase === "pending-reboot" ||
					(platform === "win32" && previous.phase === "claimed")) &&
				previous.boot === boot
			)
				return { state: "pending-reboot", operation } as const;
			let current = await os.installed();
			let receipt = same ? previous : undefined;
			if (!same) {
				if (current && !permitsUpgrade(current.version, subject.version))
					throw new Error("Desktop downgrade or unowned product refused.");
				if (previous && previous.version !== current?.version)
					throw new Error("Installed predecessor has changed.");
				if (!write) return { state: "pending", operation } as const;
				const file = join(stateRoot, `${randomUUID()}.${extension}`);
				try {
					await writeFile(file, bytes, {
						mode: 0o400,
						flag: "wx",
						flush: true,
						signal,
					});
					await os.verify(file);
					const checked = await read(true);
					if (
						identity(checked.release) !== identity(release) ||
						identity(current ?? null) !==
							identity((await os.installed()) ?? null)
					)
						throw new Error(
							"Desktop release or predecessor changed during verification.",
						);

					if (
						!(await regular(file)) ||
						sha256Digest(await readFile(file, { signal })) !== subject.digest ||
						(await host.bootId()) !== boot
					)
						throw new Error(
							"Desktop package or machine changed before installation.",
						);
					await guard?.();
					const evidence = await permission(host, subject, trust, signal);
					if (trust.now() >= release.expiresAt)
						throw new Error("Desktop feed expired before installation.");
					signal.throwIfAborted();
					receipt = {
						owner,
						operation,
						sequence: subject.sequence,
						version: subject.version,
						fence: subject.fence,
						phase: "claimed",
						boot,
						evidence,
					};
					db.set(slot, receipt);
					const phase = await os.install(file);
					receipt = { ...receipt, phase };
					db.set(slot, receipt);
					if (phase === "pending-reboot")
						return { state: phase, operation } as const;
				} finally {
					await rm(file, { force: true });
				}
				current = await os.installed();
			}
			if (
				!receipt ||
				current?.id !== packageId ||
				current.version !== subject.version
			) {
				if (receipt?.phase === "installed")
					throw new Error("Desktop installation drift requires review.");
				return { state: "pending", operation } as const;
			}
			await guard?.();
			const started = trust.now();
			const probe = await host.probe(
				subject,
				signal,
				write ? "launch" : "observe",
			);
			signal.throwIfAborted();
			if (
				probe.deviceId !== subject.deviceId ||
				probe.packageId !== current.id ||
				probe.version !== current.version ||
				probe.launched !== true ||
				probe.healthy !== true ||
				!Number.isSafeInteger(probe.observedAt) ||
				probe.observedAt < started ||
				probe.observedAt > trust.now()
			)
				throw new Error(
					"Installed product requires a successful launch and health check.",
				);
			const confirmation = await permission(host, subject, trust, signal);
			await guard?.();
			if ((await host.bootId()) !== boot || trust.now() >= release.expiresAt)
				throw new Error("Desktop enrollment changed during readback.");
			signal.throwIfAborted();
			const evidence = identity([subject, current, probe, confirmation]);
			if (write)
				db.set(slot, {
					...receipt,
					phase: "installed",
					fence: subject.fence,
					boot,
					evidence,
				});
			return {
				state: "installed",
				operation,
				evidence,
				packageId,
				version: current.version,
			} as const;
		} finally {
			db.close();
		}
	} finally {
		unlock?.();
	}
}

export async function desktopInstallReceipt(
	target: z.infer<typeof updateTarget>,
	release: MachineRelease,
	trust: DesktopFeedTrust,
	ref: OperationRef,
	targetId: Digest,
	guard: () => Promise<void>,
) {
	if (!release.write || ref.fence !== release.fence)
		throw new Error("A matching desktop operation fence is required.");
	await guard();
	const proof = await observeDesktopInstallation(target, release, trust, guard);
	if (proof.state === "download-only")
		throw new Error("This desktop format is download-only.");
	await guard();
	release.signal.throwIfAborted();
	return identity([
		"hobo.desktop-handoff/v1",
		ref.operationId,
		ref.requestDigest,
		targetId,
		ref.fence.toString(),
		proof.operation,
		proof.state,
		proof.state === "installed" ? proof.evidence : null,
	]);
}
