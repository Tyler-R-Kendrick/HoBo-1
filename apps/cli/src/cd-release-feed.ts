import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	link,
	lstat,
	open,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import type { CredentialResolver } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import { z } from "zod";
import type { MachineRelease } from "./cd-machine.js";
import type { DesktopInstallationHost } from "./cd-native-install.js";
import {
	decodeFeed,
	type FeedEnvelope,
	type FeedRelease,
	feedRelease,
	identity,
	pinnedRoot,
	type publisherPolicy,
	type readerPolicy,
	signFeedEnvelope,
	verifyFeedEnvelope,
} from "./cd-release-keys.js";
import { parseJsonValue } from "./json.js";
import { withLocalStateLockQueued } from "./local-state-lock.js";

type Target = Readonly<{
	root: string;
	sequence: number;
	publicKeyPem: string;
}>;
type Policy = z.infer<typeof readerPolicy>;
type Published = z.infer<typeof publisherPolicy>;
type Claim = Readonly<{
	tenant: string;
	owner: string;
	release: Readonly<FeedRelease>;
	signal: AbortSignal;
}>;
export type DesktopFeedTrust = Readonly<{
	installation?: DesktopInstallationHost;
	tenant: string;
	now: () => number;
	read: (subject: Claim) => Promise<
		Readonly<{
			tenant: string;
			platformSigner: string;
			revoked: boolean;
			revokedKeys: readonly string[];
			assurance: Readonly<{
				level: string;
				digest: string;
				verifiedAt: number;
				expiresAt: number;
				provenance: Readonly<{ signerIdentity: string }>;
			}>;
			retention: Readonly<{ digest: string; digests: readonly string[] }>;
		}>
	>;
	checkpoint?: (phase: "before-replace" | "after-replace") => Promise<void>;
}>;

const mark = z.strictObject({
	sequence: z.number().int().positive(),
	generation: z.number().int().positive(),
	root: z.string(),
	digest: z.string(),
});
const limit = 1024 * 1024;

async function read(path: string, max: number) {
	if (!(await lstat(path)).isFile())
		throw new Error("Unsafe desktop feed file.");
	const file = await open(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > max || (await realpath(path)) !== path)
			throw new Error("Unsafe desktop feed file.");
		const bytes = await file.readFile();
		if (bytes.length !== stat.size)
			throw new Error("Desktop feed file changed.");
		return bytes;
	} finally {
		await file.close();
	}
}

async function optional(path: string) {
	try {
		return (await read(path, limit)).toString("utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return;
		throw error;
	}
}

async function syncDirectory(path: string) {
	if (process.platform === "win32") return;
	const directory = await open(path, "r");
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

async function atomic(path: string, body: string, mode: number) {
	const temp = `${path}.${randomUUID()}`;
	try {
		await writeFile(temp, body, { flag: "wx", mode, flush: true });
		await rename(temp, path);
		await syncDirectory(dirname(path));
	} finally {
		await rm(temp, { force: true });
	}
}

async function live(
	trust: DesktopFeedTrust,
	release: FeedRelease,
	input: MachineRelease,
) {
	input.signal.throwIfAborted();
	const proof = await trust.read({
		tenant: trust.tenant,
		owner: input.owner,
		release: Object.freeze({ ...release }),
		signal: input.signal,
	});
	const now = trust.now();
	const { assurance, retention } = proof;
	if (
		!Number.isSafeInteger(now) ||
		now >= release.expiresAt ||
		!trust.tenant ||
		proof.tenant !== trust.tenant ||
		proof.platformSigner !== release.platformSigner ||
		proof.revoked !== false ||
		assurance.level !== "producer-verified" ||
		assurance.digest !== release.digest ||
		!assurance.provenance.signerIdentity.trim() ||
		!Number.isSafeInteger(assurance.verifiedAt) ||
		!Number.isSafeInteger(assurance.expiresAt) ||
		assurance.verifiedAt > now ||
		now >= assurance.expiresAt ||
		retention.digest !== release.digest ||
		!retention.digests.includes(release.digest)
	)
		throw new Error(
			"Desktop release proof is expired, unavailable or revoked.",
		);
	return proof.revokedKeys;
}

async function channel(
	target: Target,
	stateRoot: string,
	policy: Policy,
	input: MachineRelease,
	trust: DesktopFeedTrust,
) {
	const { root } = target;
	const { spec, entry } = input.app;
	const suffix = spec.entry.split(".").at(-1) ?? "";
	const extensions =
		spec.platform === "linux"
			? ["deb", "rpm", "AppImage"]
			: spec.platform === "win32"
				? ["exe", "msi"]
				: ["pkg", "dmg"];
	if (
		spec.kind !== "desktop" ||
		spec.entry.includes("/") ||
		!extensions.includes(suffix) ||
		(await realpath(root)) !== root ||
		(await realpath(stateRoot)) !== stateRoot ||
		!(await lstat(root)).isDirectory() ||
		!(await lstat(stateRoot)).isDirectory() ||
		dirname(root) === root ||
		root === stateRoot ||
		stateRoot.startsWith(root + sep)
	)
		throw new Error("Invalid desktop feed scope.");
	const scope = {
		tenant: identity(trust.tenant),
		app: spec.bindle,
		platform: spec.platform,
		arch: spec.arch,
		channel: policy.channel,
	};
	const scopeId = identity(scope);
	const path = join(root, "latest.json");
	const state = join(stateRoot, `desktop-${scopeId.slice(7)}.json`);
	const initial = pinnedRoot(target.publicKeyPem, policy);
	const digest = sha256Digest(entry);
	const desired = {
		...scope,
		version: spec.version,
		sequence: target.sequence,
		freight: input.freight,
		digest,
		size: entry.length,
		file: `${digest.slice(7)}.${suffix}`,
		platformSigner: policy.platformSigner,
	};

	function inspect(text: string) {
		const data = decodeFeed(text);
		const item = data.release;
		if (
			item.tenant !== scope.tenant ||
			item.app !== scope.app ||
			item.platform !== scope.platform ||
			item.arch !== scope.arch ||
			item.channel !== scope.channel
		)
			throw new Error("Desktop feed belongs to a different scope.");
		verifyFeedEnvelope(data, initial, scopeId, []);
		return data;
	}

	async function alreadyTrusted(data: FeedEnvelope | undefined) {
		const text = await optional(state);
		if (text === undefined) return false;
		const previous = mark.parse(parseJsonValue(text));
		const root =
			previous.generation === 1
				? initial
				: data?.rotations[previous.generation - 2]?.next;
		if (
			!data ||
			!root ||
			previous.root !== identity(root) ||
			previous.sequence > data.release.sequence ||
			(previous.sequence === data.release.sequence &&
				previous.digest !== identity(data.release))
		)
			throw new Error("Desktop feed rollback or conflicting trust chain.");
		return previous.sequence === data.release.sequence;
	}

	async function verify(data: FeedEnvelope) {
		const item = data.release;
		if (identity({ ...item, ...desired }) !== identity(item))
			throw new Error("Feed does not authorize this installer.");
		const revoked = await live(trust, item, input);
		verifyFeedEnvelope(data, initial, scopeId, revoked);
		const bytes = await read(join(root, item.file), item.size);
		if (bytes.length !== item.size || sha256Digest(bytes) !== item.digest)
			throw new Error("Desktop installer bytes changed.");
		const current = {
			sequence: item.sequence,
			generation: item.keyGeneration,
			root: item.rootDigest,
			digest: identity(item),
		};
		const persist = async () => {
			if (await alreadyTrusted(data)) return;
			if (input.write) await atomic(state, canonicalJson(current), 0o600);
		};
		if (input.write) await withLocalStateLockQueued(`${state}.sqlite`, persist);
		else await persist();
		return { release: item, bytes };
	}
	return { path, scopeId, initial, desired, inspect, verify, alreadyTrusted };
}

export async function readDesktopFeed(
	target: Target,
	stateRoot: string,
	policy: Policy,
	input: MachineRelease,
	trust: DesktopFeedTrust,
) {
	const feed = await channel(target, stateRoot, policy, input, trust);
	const data = feed.inspect((await read(feed.path, limit)).toString("utf8"));
	const verified = await feed.verify(data);
	return { ...verified, scopeId: feed.scopeId, inspect: feed.inspect };
}

export async function publishReleaseFeed(
	target: Target & { credentialRef: string },
	policy: Published,
	input: MachineRelease,
	credentials: CredentialResolver,
	camp: string,
	trust: DesktopFeedTrust,
	checkInstaller: (path: string) => Promise<void>,
) {
	const feed = await channel(target, policy.stateRoot, policy, input, trust);
	const publish = async () => {
		const prior = await optional(feed.path);
		const previous = prior === undefined ? undefined : feed.inspect(prior);
		await feed.alreadyTrusted(previous);
		const signing =
			policy.rotation?.next ?? previous?.rotations.at(-1)?.next ?? feed.initial;
		const release = feedRelease.parse({
			schema: "hobo.desktop-update/v2",
			...feed.desired,
			expiresAt: policy.expiresAt,
			operationId: policy.operationId,
			keyGeneration: signing.generation,
			rootDigest: identity(signing),
		});
		if (previous?.release.sequence === target.sequence) {
			if (identity(previous.release) !== identity(release))
				throw new Error("Conflicting desktop release.");
			await feed.verify(previous);
			return true;
		}
		if (
			(previous?.release.sequence ?? 0) !== policy.expectedSequence ||
			target.sequence <= policy.expectedSequence ||
			previous?.release.operationId === policy.operationId
		)
			throw new Error("Desktop pointer changed.");
		if (!input.write) return false;
		const revoked = await live(trust, release, input);
		const data = await signFeedEnvelope(
			release,
			previous,
			feed.initial,
			feed.scopeId,
			credentials,
			camp,
			[target.credentialRef, ...policy.additionalRefs],
			policy,
		);
		verifyFeedEnvelope(data, feed.initial, feed.scopeId, revoked);
		const bytes = canonicalJson(data);
		if (Buffer.byteLength(bytes) > limit)
			throw new Error("Oversized desktop metadata.");
		const artifact = join(target.root, release.file);
		const temp = join(target.root, `.${randomUUID()}.${release.file}`);
		try {
			await writeFile(temp, input.app.entry, {
				flag: "wx",
				mode: 0o644,
				flush: true,
			});
			await checkInstaller(temp);
			if (sha256Digest(await read(temp, release.size)) !== release.digest)
				throw new Error("Installer verification failed.");
			try {
				await link(temp, artifact);
			} catch (error) {
				if (
					!(
						error instanceof Error &&
						"code" in error &&
						error.code === "EEXIST"
					)
				)
					throw error;
				if (sha256Digest(await read(artifact, release.size)) !== release.digest)
					throw new Error("Existing installer digest mismatch.");
			}
		} finally {
			await rm(temp, { force: true });
		}
		await syncDirectory(target.root);
		await trust.checkpoint?.("before-replace");
		verifyFeedEnvelope(
			data,
			feed.initial,
			feed.scopeId,
			await live(trust, release, input),
		);
		if ((await optional(feed.path)) !== prior)
			throw new Error("Desktop pointer changed.");
		input.signal.throwIfAborted();
		await atomic(feed.path, bytes, 0o644);
		await trust.checkpoint?.("after-replace");
		await feed.verify(
			feed.inspect((await read(feed.path, limit)).toString("utf8")),
		);
		return true;
	};
	return input.write
		? withLocalStateLockQueued(
				join(target.root, ".update-lock.sqlite"),
				publish,
			)
		: publish();
}
