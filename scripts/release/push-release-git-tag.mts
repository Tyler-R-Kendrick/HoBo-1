#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReleaseRef } from "../lib/release-version.mts";
import {
	type Ed25519Key,
	ed25519PublicLine,
	parseEd25519PublicLine,
	parseOpenSshEd25519PrivateKey,
	sshSign,
} from "../lib/ssh-sig.mts";

export const RELEASE_TAGGER =
	"github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>";

const root = join(import.meta.dirname, "..", "..");

function parseArgs(argv: string[]) {
	let tag = "";
	let commit = "HEAD";
	let dryRun = false;
	let signerOut = "";
	let push = false;
	for (let i = 2; i < argv.length; i++) {
		const arg = argv[i] ?? "";
		if (arg === "--tag") tag = argv[++i] ?? "";
		else if (arg === "--commit") commit = argv[++i] ?? "HEAD";
		else if (arg === "--dry-run") dryRun = true;
		else if (arg === "--signer-out") signerOut = argv[++i] ?? "";
		else if (arg === "--push") push = true;
	}
	if (!tag.trim()) {
		console.error(
			"usage: push-release-git-tag.mts --tag <v0.0.0-alpha.N> [--commit <rev>] [--signer-out <allowed_signers path>] [--dry-run] | --tag <tag> --push",
		);
		process.exit(2);
	}
	return {
		tag: tag.trim(),
		commit,
		dryRun,
		signerOut: signerOut.trim(),
		push,
	};
}

export function ephemeralReleaseSigningKey(): Ed25519Key {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const seed = privateKey.export({ format: "jwk" }).d;
	const raw = publicKey.export({ format: "jwk" }).x;
	if (!seed || !raw) throw new Error("ed25519 key export returned no key");
	return {
		publicKey: Buffer.from(raw, "base64url"),
		seed: Buffer.from(seed, "base64url"),
	};
}

export function releaseTagMessage(tag: string, signer: string): string {
	return [
		`HoBo release ${tag}`,
		"",
		"Signed with a one-time key attested by .github/workflows/release-hobo.yml on main.",
		"allowed_signers:",
		signer,
	].join("\n");
}

export function releaseAllowedSignersLine(key: Ed25519Key): string {
	return `41898282+github-actions[bot]@users.noreply.github.com namespaces="git" ${ed25519PublicLine(key.publicKey)}`;
}

function runGit(args: string[]): string {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(
			`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`,
		);
	}
	return result.stdout ?? "";
}

function tagExists(tag: string): boolean {
	const result = spawnSync("git", ["rev-parse", `refs/tags/${tag}`], {
		cwd: root,
		encoding: "utf8",
	});
	return result.status === 0;
}

export type ReleaseKeyEntries = Readonly<{
	HOBO_RELEASE_TAG_SSH_PRIVATE_KEY?: string;
	HOBO_RELEASE_TAG_SSH_SIGNING_KEY?: string;
}>;

export type ReleaseKeyCredentials = Readonly<{
	resolve(
		ref: string,
		scope: string,
	): Promise<Readonly<Record<string, string>>>;
}>;

export const RELEASE_TAG_KEY_REF = "owner://HOBO_RELEASE_TAG_SSH_PRIVATE_KEY";
export const RELEASE_TAG_PUBLIC_KEY_REF =
	"owner://HOBO_RELEASE_TAG_SSH_SIGNING_KEY";

export const RELEASE_TAG_KEY_UNAVAILABLE = `the release tag signing key lives only in the owner's secret store (${RELEASE_TAG_KEY_REF}); it is never read from the environment, and this run has no owner store session, so no tag was signed. Sign the release tag through HoBo with the owner's store session (HoBo MCP choose_secret_store).`;

export async function ownerReleaseSigningKey(
	credentials: ReleaseKeyCredentials,
): Promise<Ed25519Key> {
	const read = async (ref: string) =>
		(await credentials.resolve(ref, "release.tag").catch(() => undefined))
			?.token;
	const privateKey = await read(RELEASE_TAG_KEY_REF);
	if (!privateKey) throw new Error(RELEASE_TAG_KEY_UNAVAILABLE);
	const publishedKey = await read(RELEASE_TAG_PUBLIC_KEY_REF);
	return releaseSigningKey({
		HOBO_RELEASE_TAG_SSH_PRIVATE_KEY: privateKey,
		...(publishedKey
			? { HOBO_RELEASE_TAG_SSH_SIGNING_KEY: publishedKey }
			: undefined),
	});
}

export function releaseSigningKey(entries: ReleaseKeyEntries): Ed25519Key {
	const keyMaterial = entries.HOBO_RELEASE_TAG_SSH_PRIVATE_KEY?.trim();
	if (!keyMaterial) {
		throw new Error(
			"HOBO_RELEASE_TAG_SSH_PRIVATE_KEY is required (an unencrypted OpenSSH ed25519 private key)",
		);
	}
	const key = parseOpenSshEd25519PrivateKey(keyMaterial);
	const published = entries.HOBO_RELEASE_TAG_SSH_SIGNING_KEY?.trim();
	if (published) {
		const expected = parseEd25519PublicLine(published);
		if (!expected.equals(key.publicKey)) {
			throw new Error(
				"HOBO_RELEASE_TAG_SSH_SIGNING_KEY is not the public half of HOBO_RELEASE_TAG_SSH_PRIVATE_KEY",
			);
		}
	}
	return key;
}

export function tagPayload(options: {
	readonly commit: string;
	readonly tag: string;
	readonly tagger: string;
	readonly epochSeconds: number;
	readonly message: string;
}): string {
	return [
		`object ${options.commit}`,
		"type commit",
		`tag ${options.tag}`,
		`tagger ${options.tagger} ${options.epochSeconds} +0000`,
		"",
		`${options.message.replace(/\n*$/u, "")}\n`,
	].join("\n");
}

export function signedTagObject(payload: string, key: Ed25519Key): string {
	return `${payload}${sshSign(Buffer.from(payload, "utf8"), key)}`;
}

function writeTag(tag: string, object: string): string {
	const made = spawnSync("git", ["mktag"], {
		cwd: root,
		input: object,
		encoding: "utf8",
	});
	if (made.status !== 0) {
		throw new Error(`git mktag failed: ${made.stderr || made.stdout}`);
	}
	const sha = (made.stdout ?? "").trim();
	runGit(["update-ref", `refs/tags/${tag}`, sha, ""]);
	return sha;
}

function httpsRemote(env: NodeJS.ProcessEnv): string {
	const token = env.GITHUB_TOKEN?.trim();
	const repository = env.GITHUB_REPOSITORY?.trim();
	if (!token || !repository) {
		throw new Error(
			"GITHUB_TOKEN and GITHUB_REPOSITORY are required to push tags over HTTPS (deploy keys cannot push)",
		);
	}
	return `https://x-access-token:${token}@github.com/${repository}.git`;
}

function remoteTagObject(tag: string, env: NodeJS.ProcessEnv): string {
	const listed = runGit(["ls-remote", httpsRemote(env), `refs/tags/${tag}`]);
	return listed.split(/\s+/u)[0] ?? "";
}

function pushTagOverHttps(tag: string, env: NodeJS.ProcessEnv): void {
	const url = httpsRemote(env);
	const result = spawnSync("git", ["push", url, `refs/tags/${tag}`], {
		cwd: root,
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(
			`git push (HTTPS) failed: ${result.stderr || result.stdout}`,
		);
	}
}

function main(): void {
	const { tag, commit, dryRun, signerOut, push } = parseArgs(process.argv);
	const parsed = parseReleaseRef(tag);
	if (parsed.npmDistTag !== "alpha") {
		throw new Error(
			`refusing to create tag with npm dist-tag ${parsed.npmDistTag}`,
		);
	}
	if (parsed.train !== "full") {
		throw new Error(`refusing to create non-full train tag ${tag}`);
	}
	if (push) {
		const local = runGit(["rev-parse", `refs/tags/${tag}`]).trim();
		const remote = remoteTagObject(tag, process.env);
		if (remote === local) {
			console.log(`tag ${tag} is already on the remote; skip push`);
			return;
		}
		if (remote) {
			throw new Error(
				`remote tag ${tag} is ${remote}, not the attested ${local}; refusing to replace it`,
			);
		}
		pushTagOverHttps(tag, process.env);
		console.log(`pushed signed tag ${tag} (HTTPS)`);
		return;
	}
	const commitSha = runGit(["rev-parse", commit]).trim();
	if (tagExists(tag)) {
		const existing = runGit(["rev-parse", `${tag}^{commit}`]).trim();
		if (existing !== commitSha) {
			throw new Error(
				`tag ${tag} already points at ${existing}; refusing to move to ${commitSha}`,
			);
		}
		console.log(`tag ${tag} already exists at ${commitSha}; nothing to sign`);
		return;
	}
	if (dryRun) {
		console.log(`would create signed tag ${tag} at ${commitSha}`);
		return;
	}
	const key = ephemeralReleaseSigningKey();
	const signer = releaseAllowedSignersLine(key);
	writeTag(
		tag,
		signedTagObject(
			tagPayload({
				commit: commitSha,
				tag,
				tagger: process.env.HOBO_RELEASE_TAGGER?.trim() || RELEASE_TAGGER,
				epochSeconds: Math.floor(Date.now() / 1000),
				message: releaseTagMessage(tag, signer),
			}),
			key,
		),
	);
	if (signerOut) {
		mkdirSync(dirname(signerOut), { recursive: true });
		writeFileSync(signerOut, `${signer}\n`, "utf8");
	}
	console.log(`signed tag ${tag} -> ${commitSha} locally with a one-time key`);
	console.log(`allowed_signers: ${signer}`);
}

export async function signAndPushReleaseTag(input: {
	readonly tag: string;
	readonly commitSha: string;
	readonly credentials: ReleaseKeyCredentials;
}): Promise<void> {
	const { tag, commitSha } = input;
	const key = await ownerReleaseSigningKey(input.credentials);
	const payload = tagPayload({
		commit: commitSha,
		tag,
		tagger: process.env.HOBO_RELEASE_TAGGER?.trim() || RELEASE_TAGGER,
		epochSeconds: Math.floor(Date.now() / 1000),
		message: `HoBo release ${tag}`,
	});
	writeTag(tag, signedTagObject(payload, key));
	pushTagOverHttps(tag, process.env);
	console.log(`pushed signed tag ${tag} -> ${commitSha} (HTTPS)`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main();
}
