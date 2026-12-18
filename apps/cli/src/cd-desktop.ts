import { execFile } from "node:child_process";
import {
	createPrivateKey,
	createPublicKey,
	randomUUID,
	sign,
} from "node:crypto";
import {
	lstat,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { CredentialResolver } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { z } from "zod";
import type { MachineRelease } from "./cd-machine.js";
import { observeDesktopInstallation } from "./cd-native-install.js";
import {
	type DesktopFeedTrust,
	publishReleaseFeed,
	readDesktopFeed,
} from "./cd-release-feed.js";
import {
	type FeedRelease,
	publisherPolicy,
	readerPolicy,
} from "./cd-release-keys.js";
import { parseJsonValue } from "./json.js";
import { acquireLocalStateLock } from "./local-state-lock.js";
import { createTrustRootVerifier, SIGNATURE_PREFIX } from "./trust-root.js";

export const desktopTarget = z.strictObject({
	type: z.literal("desktop-feed"),
	root: z.string().refine(isAbsolute),
	sequence: z.number().int().positive().safe(),
	credentialRef: z.string().regex(/^owner:\/\/[a-zA-Z0-9_-]+$/u),
	publicKeyPem: z.string().max(512),
	signTool: z.string().refine(isAbsolute).optional(),
	policy: publisherPolicy.optional(),
});
export const updateTarget = desktopTarget
	.omit({ credentialRef: true, type: true })
	.extend({
		type: z.literal("desktop-update"),
		policy: readerPolicy.optional(),
		stateRoot: z.string().refine(isAbsolute),
		packageId: z
			.string()
			.regex(/^(?:[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,159}|\{[a-fA-F0-9-]{36}\})$/u),
	});
type Update = z.infer<typeof updateTarget>;
type Target = z.infer<typeof desktopTarget>;
const metadata = z.strictObject({
	schema: z.literal("hobo.desktop-update/v1"),
	bindle: z.string(),
	platform: z.enum(["darwin", "win32", "linux"]),
	arch: z.enum(["x64", "arm64", "universal"]),
	version: z.string(),
	sequence: z.number().int().positive().safe(),
	freight: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
	file: z
		.string()
		.regex(/^[a-f0-9]{64}\.(?:msi|exe|pkg|dmg|AppImage|deb|rpm)$/u),
	digest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
});
const signed = z.strictObject({ release: metadata, signature: z.string() });
function fingerprint(release: z.infer<typeof metadata> | FeedRelease) {
	return sha256Digest(Buffer.from(JSON.stringify(release)));
}
function verify(data: z.infer<typeof signed>, target: Target | Update) {
	if (createPublicKey(target.publicKeyPem).asymmetricKeyType !== "ed25519")
		throw new Error("Invalid update trust root.");
	const verifier = createTrustRootVerifier([
		{ id: "desktop", publicKeyPem: target.publicKeyPem },
	]);
	if (
		verifier.verify({
			providerId: "desktop",
			productDefinitionId: "hobo.desktop-update/v1",
			signature: data.signature,
			evidenceDigest: fingerprint(data.release),
		}) !== "valid"
	)
		throw new Error("Untrusted update signature.");
}

async function checkInstaller(file: string, target: Target | Update) {
	const run = promisify(execFile);
	const opts = { timeout: 30000, windowsHide: true, maxBuffer: 65536 };
	if (file.endsWith(".pkg") || file.endsWith(".dmg")) {
		if (process.platform !== "darwin")
			throw new Error("A macOS signing host is required.");
		await run("/usr/bin/xcrun", ["stapler", "validate", file], opts);
		if (file.endsWith(".pkg"))
			await run("/usr/sbin/pkgutil", ["--check-signature", file], opts);
		else await run("/usr/bin/codesign", ["--verify", "--strict", file], opts);
	} else if (file.endsWith(".exe") || file.endsWith(".msi")) {
		if (process.platform !== "win32" || !target.signTool)
			throw new Error("The Windows SDK signing tool is required.");
		await run(target.signTool, ["verify", "/pa", "/all", file], opts);
	}
}

async function existing(
	path: string,
	target: Target | Update,
	feed?: Awaited<ReturnType<typeof readDesktopFeed>>,
) {
	try {
		if (feed) {
			const result = feed.inspect(await readFile(path, "utf8")).release;
			return { ...result, bindle: result.app };
		}
		const raw = signed.parse(parseJsonValue(await readFile(path, "utf8")));
		verify(raw, target);
		return raw.release;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		throw error;
	}
}

export async function publishDesktop(
	target: Target,
	release: MachineRelease,
	credentials: CredentialResolver,
	camp: string,
	trust?: DesktopFeedTrust,
) {
	if (target.policy) {
		if (!trust) throw new Error("Missing desktop feed trust authority.");
		return publishReleaseFeed(
			target,
			target.policy,
			release,
			credentials,
			camp,
			trust,
			(path) => checkInstaller(path, target),
		);
	}
	const { spec, entry } = release.app;
	const suffix = spec.entry.split(".").at(-1) ?? "";
	const { root } = target;
	if (
		spec.kind !== "desktop" ||
		spec.entry.includes("/") ||
		!(
			spec.platform === "darwin"
				? ["pkg", "dmg"]
				: spec.platform === "win32"
					? ["msi", "exe"]
					: ["deb", "rpm", "AppImage"]
		).includes(suffix) ||
		(await realpath(root)) !== root ||
		!(await lstat(root)).isDirectory()
	)
		throw new Error("Incompatible desktop channel.");
	const digest = sha256Digest(entry);
	const desired = metadata.parse({
		schema: "hobo.desktop-update/v1",
		bindle: spec.bindle,
		platform: spec.platform,
		arch: spec.arch,
		version: spec.version,
		sequence: target.sequence,
		freight: release.freight,
		file: `${digest.slice(7)}.${suffix}`,
		digest,
	});
	const path = join(root, "latest.json");
	const artifact = join(root, desired.file);
	const unlock = release.write
		? acquireLocalStateLock(join(root, ".update-lock.sqlite"))
		: undefined;
	try {
		release.signal.throwIfAborted();
		const prior = await existing(path, target);
		if (
			prior &&
			(prior.bindle !== spec.bindle ||
				prior.arch !== spec.arch ||
				prior.platform !== spec.platform ||
				prior.sequence > desired.sequence ||
				(prior.sequence === desired.sequence &&
					fingerprint(prior) !== fingerprint(desired)))
		)
			throw new Error("Update channel mismatch or downgrade.");
		if (prior?.sequence === desired.sequence) {
			if (
				(await realpath(artifact)) !== artifact ||
				sha256Digest(await readFile(artifact)) !== digest
			)
				throw new Error("Published installer drifted.");
			return true;
		}
		if (!release.write) return false;
		const material = await credentials.resolve(
			target.credentialRef,
			`cd-realize:${camp}`,
		);
		if (!material.token) throw new Error("No update signing identity.");
		const signer = createPrivateKey(material.token);
		if (signer.asymmetricKeyType !== "ed25519")
			throw new Error("Invalid update signer.");
		const signature =
			SIGNATURE_PREFIX +
			sign(null, Buffer.from(fingerprint(desired)), signer).toString("base64");
		const data = { release: desired, signature };
		verify(data, target);
		const temp = join(root, `.${randomUUID()}.${suffix}`);
		const next = `${path}.${randomUUID()}`;
		try {
			await writeFile(temp, entry, { flag: "wx", mode: 0o644, flush: true });
			await checkInstaller(temp, target);
			if (sha256Digest(await readFile(temp)) !== digest)
				throw new Error("Installer verification failed.");
			release.signal.throwIfAborted();
			await rename(temp, artifact);
			await writeFile(next, JSON.stringify(data), {
				flag: "wx",
				mode: 0o644,
				flush: true,
			});
			release.signal.throwIfAborted();
			await rename(next, path);
		} finally {
			await rm(temp, { force: true });
			await rm(next, { force: true });
		}
		const actual = await existing(path, target);
		return (
			!!actual &&
			fingerprint(actual) === fingerprint(desired) &&
			sha256Digest(await readFile(artifact)) === digest
		);
	} finally {
		unlock?.();
	}
}

export async function applyDesktopUpdate(
	target: Update,
	release: MachineRelease,
	installer?: {
		install(path: string): Promise<void>;
		installed(id: string, version: string): Promise<boolean>;
	},
	trust?: DesktopFeedTrust,
) {
	const { spec, entry } = release.app;
	if (!installer || trust?.installation) {
		if (!trust) throw new Error("Missing trusted desktop installation policy.");
		const result = await observeDesktopInstallation(target, release, trust);
		if (result.state === "download-only")
			throw new Error("This desktop format is download-only.");
		return result.state === "installed";
	}
	const { root, stateRoot, sequence, packageId } = target;
	if (
		spec.platform !== process.platform ||
		spec.kind !== "desktop" ||
		(spec.arch !== "universal" && spec.arch !== process.arch) ||
		(await realpath(root)) !== root ||
		(await realpath(stateRoot)) !== stateRoot ||
		root === stateRoot
	)
		throw new Error("Wrong installation host.");
	const releaseFile = join(root, "latest.json");
	const verifyFeed = async () => {
		if (!target.policy) return;
		if (!trust) throw new Error("Missing desktop feed trust authority.");
		return readDesktopFeed(target, stateRoot, target.policy, release, trust);
	};
	const feed = await verifyFeed();
	const next = feed
		? { ...feed.release, bindle: feed.release.app }
		: await existing(releaseFile, target);
	const suffix =
		process.platform === "linux"
			? "deb"
			: process.platform === "darwin"
				? "pkg"
				: "msi";
	if (
		!next ||
		next.bindle !== spec.bindle ||
		next.version !== spec.version ||
		next.platform !== spec.platform ||
		next.arch !== spec.arch ||
		next.sequence !== sequence ||
		next.freight !== release.freight ||
		next.digest !== sha256Digest(entry) ||
		next.file !== `${next.digest.slice(7)}.${suffix}` ||
		!spec.entry.endsWith(`.${suffix}`)
	)
		throw new Error("Feed does not authorize this update.");
	const unlock = release.write
		? acquireLocalStateLock(join(stateRoot, "update.sqlite"))
		: undefined;
	try {
		const path = join(
			stateRoot,
			feed ? `accepted-${feed.scopeId.slice(7)}.json` : "accepted.json",
		);
		const previous = await existing(path, target, feed);
		if (
			previous &&
			(previous.bindle !== next.bindle ||
				previous.platform !== next.platform ||
				previous.arch !== next.arch ||
				previous.sequence > sequence ||
				(previous.sequence === sequence &&
					fingerprint(previous) !== fingerprint(next)))
		)
			throw new Error("Rejected stale or conflicting update.");
		const same = previous?.sequence === next.sequence;
		const installed = await installer.installed(packageId, spec.version);
		if (same && installed) return true;
		if (!release.write) return false;
		if (same || installed)
			throw new Error(
				"Uncertain installation. Verify the local package before authorizing another release.",
			);
		{
			const copy = `${path}.${randomUUID()}`;
			try {
				await writeFile(copy, await readFile(releaseFile), {
					flag: "wx",
					mode: 0o600,
					flush: true,
				});
				const checked = await existing(copy, target, feed);
				if (!checked || fingerprint(checked) !== fingerprint(next))
					throw new Error("Feed changed.");
				await rename(copy, path);
			} finally {
				await rm(copy, { force: true });
			}
		}
		const artifact = join(stateRoot, `${randomUUID()}.${suffix}`);
		try {
			await writeFile(artifact, entry, {
				flag: "wx",
				mode: 0o600,
				flush: true,
			});
			await checkInstaller(artifact, target);
			if (sha256Digest(await readFile(artifact)) !== next.digest)
				throw new Error("Installer changed.");
			release.signal.throwIfAborted();
			if (feed) await verifyFeed();
			await installer.install(artifact);
			return await installer.installed(packageId, spec.version);
		} finally {
			await rm(artifact, { force: true });
		}
	} finally {
		unlock?.();
	}
}
