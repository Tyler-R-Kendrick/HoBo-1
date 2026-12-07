import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	ensureGitHubRelease,
	previousSeriesTag,
	RELEASE_BODY_LIMIT,
	releaseTagSeriesPrefix,
	type ReleaseApiRequest,
	releaseNotesWithinLimit,
} from "../release/create-github-release.mts";
import {
	ephemeralReleaseSigningKey,
	ownerReleaseSigningKey,
	releaseAllowedSignersLine,
	releaseTagMessage,
	RELEASE_TAGGER,
	releaseSigningKey,
	signedTagObject,
	tagPayload,
} from "../release/push-release-git-tag.mts";
import {
	ed25519PublicLine,
	parseOpenSshEd25519PrivateKey,
	sshSign,
	sshVerify,
} from "../lib/ssh-sig.mts";

// The tag object of v0.0.0-alpha.2, signed by `git tag -s` with ssh-keygen.
// Checking it here proves the verifier reads git's real sshsig output.
const ALPHA_2_PAYLOAD =
	"object df8f484817a7f5f8dcd7df1946e86e3144ff9f9d\ntype commit\ntag v0.0.0-alpha.2\ntagger Cursor Agent <cursoragent@cursor.com> 1793841028 +0000\n\nHoBo v0.0.0-alpha.2\n";
const ALPHA_2_SIGNATURE =
	"-----BEGIN SSH SIGNATURE-----\nU1NIU0lHAAAAAQAAADMAAAALc3NoLWVkMjU1MTkAAAAg+qImwGMCy/grKZ50VxRHz3VfWW\nAL3QNbzIy2Nwcn+nQAAAADZ2l0AAAAAAAAAAZzaGE1MTIAAABTAAAAC3NzaC1lZDI1NTE5\nAAAAQPCDL724xyhChG65BdhuV5EFoWiHF0fGVh4EAKFwWPiYwtiXBwZh8HwB+/J9i+VROk\nIzIIZEKZLEdqdFXTYGfwU=\n-----END SSH SIGNATURE-----\n";

function wire(value: Buffer | string): Buffer {
	const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
	const length = Buffer.alloc(4);
	length.writeUInt32BE(body.length);
	return Buffer.concat([length, body]);
}

/** An unencrypted openssh-key-v1 file for a fresh ed25519 key, as ssh-keygen writes it. */
/** A key file and its public line. */
interface TestKey {
	readonly pem: string;
	readonly publicLine: string;
}

function openSshKey(options: { cipher?: string } = {}): TestKey {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const seed = Buffer.from(
		privateKey.export({ format: "jwk" }).d ?? "",
		"base64url",
	);
	const pub = Buffer.from(
		publicKey.export({ format: "jwk" }).x ?? "",
		"base64url",
	);
	const publicBlob = Buffer.concat([wire("ssh-ed25519"), wire(pub)]);
	const check = Buffer.from([1, 2, 3, 4]);
	let secret = Buffer.concat([
		check,
		check,
		wire("ssh-ed25519"),
		wire(pub),
		wire(Buffer.concat([seed, pub])),
		wire("release@test"),
	]);
	const pad: number[] = [];
	for (let i = 1; (secret.length + pad.length) % 8 !== 0; i++) pad.push(i);
	secret = Buffer.concat([secret, Buffer.from(pad)]);
	const cipher = options.cipher ?? "none";
	const body = Buffer.concat([
		Buffer.from("openssh-key-v1\0", "latin1"),
		wire(cipher),
		wire(cipher === "none" ? "none" : "bcrypt"),
		wire(""),
		Buffer.from([0, 0, 0, 1]),
		wire(publicBlob),
		wire(secret),
	]).toString("base64");
	const lines = body.match(/.{1,70}/gu) ?? [];
	return {
		pem: `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join("\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
		publicLine: ed25519PublicLine(pub),
	};
}

describe("ssh signatures", () => {
	it("verifies the real signature git wrote on v0.0.0-alpha.2", () => {
		const verified = sshVerify(Buffer.from(ALPHA_2_PAYLOAD), ALPHA_2_SIGNATURE);
		expect(verified.namespace).toBe("git");
		expect(verified.publicKey).toHaveLength(32);
	});

	it("refuses that signature over a changed tag", () => {
		const changed = ALPHA_2_PAYLOAD.replace("alpha.2\n", "alpha.3\n");
		expect(() => sshVerify(Buffer.from(changed), ALPHA_2_SIGNATURE)).toThrow(
			/does not verify/,
		);
	});

	it("signs a tag object that the same check accepts, in git's layout", () => {
		const { pem } = openSshKey();
		const key = parseOpenSshEd25519PrivateKey(pem);
		const payload = tagPayload({
			commit: "df8f484817a7f5f8dcd7df1946e86e3144ff9f9d",
			tag: "v0.0.0-alpha.122",
			tagger: RELEASE_TAGGER,
			epochSeconds: 1793900000,
			message: "HoBo release v0.0.0-alpha.122",
		});
		expect(payload).toBe(
			`object df8f484817a7f5f8dcd7df1946e86e3144ff9f9d\ntype commit\ntag v0.0.0-alpha.122\ntagger ${RELEASE_TAGGER} 1793900000 +0000\n\nHoBo release v0.0.0-alpha.122\n`,
		);
		const object = signedTagObject(payload, key);
		expect(object.startsWith(payload)).toBe(true);
		const signature = object.slice(payload.length);
		expect(signature).toMatch(
			/^-----BEGIN SSH SIGNATURE-----\n([A-Za-z0-9+/=]{1,70}\n)+-----END SSH SIGNATURE-----\n$/u,
		);
		expect(sshVerify(Buffer.from(payload), signature).publicKey).toEqual(
			key.publicKey,
		);
		expect(() =>
			sshVerify(Buffer.from(payload.replace("122", "123")), signature),
		).toThrow(/does not verify/);
	});
});

describe("release signing key", () => {
	it("reads the private key and accepts its own public half", () => {
		const { pem, publicLine } = openSshKey();
		const key = releaseSigningKey({
			HOBO_RELEASE_TAG_SSH_PRIVATE_KEY: pem,
			HOBO_RELEASE_TAG_SSH_SIGNING_KEY: `key::${publicLine} release@test`,
		});
		expect(ed25519PublicLine(key.publicKey)).toBe(publicLine);
	});

	// Run 43236508916: the release tag failed on the published-key check.
	it("accepts the published key as an allowed_signers line or quoted", () => {
		const { pem, publicLine } = openSshKey();
		for (const published of [
			`github-actions[bot]@users.noreply.github.com namespaces="git" ${publicLine} release@test`,
			`"${publicLine} release@test"`,
			// A principal that is itself spelled like the key type.
			`ssh-ed25519 ${publicLine} release@test`,
		]) {
			const key = releaseSigningKey({
				HOBO_RELEASE_TAG_SSH_PRIVATE_KEY: pem,
				HOBO_RELEASE_TAG_SSH_SIGNING_KEY: published,
			});
			expect(ed25519PublicLine(key.publicKey)).toBe(publicLine);
		}
	});

	it("says what a published key it cannot read looks like, without echoing it", () => {
		const { pem } = openSshKey();
		const check = (published: string) => () =>
			releaseSigningKey({
				HOBO_RELEASE_TAG_SSH_PRIVATE_KEY: pem,
				HOBO_RELEASE_TAG_SSH_SIGNING_KEY: published,
			});
		expect(check(pem)).toThrow(/it is a private key/);
		expect(check("SHA256:abcdefghijklmnop")).toThrow(/key fingerprint/);
		expect(check("AAAAC3NzaC1lZDI1NTE5AAAAIL")).toThrow(
			/1 field\(s\) and none is ssh-ed25519/,
		);
		expect(check("ssh-rsa AAAAB3Nza")).toThrow(/it is a ssh-rsa key/);
		// Never echo any part of a value that is not a known key type.
		for (const secret of [
			"sk-proj-SECRETTOKEN123",
			'"sk-proj-SECRETTOKEN123 extra"',
			"ssh-rsaSECRETBLOB",
		]) {
			expect(check(secret)).toThrow(/expected "ssh-ed25519 <base64>"/);
			expect(check(secret)).not.toThrow(/SECRET/);
		}
	});

	it("refuses a published key that is not the private key's", () => {
		const { pem } = openSshKey();
		const other = openSshKey();
		expect(() =>
			releaseSigningKey({
				HOBO_RELEASE_TAG_SSH_PRIVATE_KEY: pem,
				HOBO_RELEASE_TAG_SSH_SIGNING_KEY: other.publicLine,
			}),
		).toThrow(/not the public half/);
	});

	it("resolves the key from the owner's store and refuses without it", async () => {
		const { pem, publicLine } = openSshKey();
		const asked: string[] = [];
		const store = (entries: Readonly<Record<string, string>>) => ({
			async resolve(ref: string) {
				asked.push(ref);
				const token = entries[ref];
				if (token === undefined) throw new Error(`${ref} is not stored`);
				return { token };
			},
		});
		const key = await ownerReleaseSigningKey(
			store({
				"owner://HOBO_RELEASE_TAG_SSH_PRIVATE_KEY": pem,
				"owner://HOBO_RELEASE_TAG_SSH_SIGNING_KEY": publicLine,
			}),
		);
		expect(ed25519PublicLine(key.publicKey)).toBe(publicLine);
		expect(asked).toEqual([
			"owner://HOBO_RELEASE_TAG_SSH_PRIVATE_KEY",
			"owner://HOBO_RELEASE_TAG_SSH_SIGNING_KEY",
		]);
		await expect(ownerReleaseSigningKey(store({}))).rejects.toThrow(
			/owner:\/\/HOBO_RELEASE_TAG_SSH_PRIVATE_KEY.*never read from the environment/,
		);
	});

	it("names the missing secret, and refuses an encrypted key", () => {
		expect(() => releaseSigningKey({})).toThrow(
			/HOBO_RELEASE_TAG_SSH_PRIVATE_KEY is required/,
		);
		const { pem } = openSshKey({ cipher: "aes256-ctr" });
		expect(() =>
			releaseSigningKey({ HOBO_RELEASE_TAG_SSH_PRIVATE_KEY: pem }),
		).toThrow(/encrypted keys are not supported/);
	});
});

describe("GitHub Release", () => {
	type Call = { url: string; method: string; body?: string | undefined };
	function api(answers: Array<{ status: number; text?: string }>) {
		const calls: Call[] = [];
		const request: ReleaseApiRequest = async (url, init) => {
			calls.push({ url, method: init.method, body: init.body });
			const next = answers.shift() ?? { status: 500 };
			return { status: next.status, text: next.text ?? "" };
		};
		return { calls, request };
	}
	const base = {
		repository: "Hobo-Labs/HoBo",
		token: "t",
		tag: "v0.0.0-alpha.122",
		sleep: async () => {},
	};
	const refs = (...tags: string[]) => ({
		status: 200,
		text: JSON.stringify(tags.map((tag) => ({ ref: `refs/tags/${tag}` }))),
	});
	const notes = (body: string) => ({
		status: 200,
		text: JSON.stringify({ name: "x", body }),
	});

	it("leaves an existing release alone", async () => {
		const { calls, request } = api([{ status: 200 }]);
		await expect(
			ensureGitHubRelease({ ...base, prerelease: true, request }),
		).resolves.toBe("exists");
		expect(calls.map((c) => c.method)).toEqual(["GET"]);
	});

	it("creates a prerelease with notes since the previous tag in the series", async () => {
		const { calls, request } = api([
			{ status: 404 },
			refs(
				"v0.0.0-alpha.2",
				"v0.0.0-alpha.12",
				"v0.0.0-alpha.120",
				"v0.0.0-alpha.122",
				"v0.0.0-alpha.1220",
			),
			notes("## What's Changed\n* one by @a in #1\n"),
			{ status: 201 },
		]);
		await expect(
			ensureGitHubRelease({ ...base, prerelease: true, request }),
		).resolves.toBe("created");
		expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
			"GET https://api.github.com/repos/Hobo-Labs/HoBo/releases/tags/v0.0.0-alpha.122",
			"GET https://api.github.com/repos/Hobo-Labs/HoBo/git/matching-refs/tags/v",
			"POST https://api.github.com/repos/Hobo-Labs/HoBo/releases/generate-notes",
			"POST https://api.github.com/repos/Hobo-Labs/HoBo/releases",
		]);
		expect(JSON.parse(calls[2]?.body ?? "{}")).toEqual({
			tag_name: "v0.0.0-alpha.122",
			previous_tag_name: "v0.0.0-alpha.120",
		});
		expect(JSON.parse(calls[3]?.body ?? "{}")).toEqual({
			tag_name: "v0.0.0-alpha.122",
			name: "v0.0.0-alpha.122",
			prerelease: true,
			body: "## What's Changed\n* one by @a in #1\n",
		});
	});

	it("lets GitHub pick the range for the first tag in a series", async () => {
		const { calls, request } = api([
			{ status: 404 },
			refs("v0.0.0-alpha.122"),
			notes("notes"),
			{ status: 201 },
		]);
		await expect(
			ensureGitHubRelease({ ...base, prerelease: true, request }),
		).resolves.toBe("created");
		expect(JSON.parse(calls[2]?.body ?? "{}")).toEqual({
			tag_name: "v0.0.0-alpha.122",
		});
	});

	it("keeps the newest changes when the notes are over GitHub's limit", async () => {
		const changelog =
			"**Full Changelog**: https://github.com/Hobo-Labs/HoBo/compare/v0.0.0-alpha.2...v0.0.0-alpha.122";
		const items = Array.from(
			{ length: 4000 },
			(_, i) => `* change ${i} by @someone in #${i}`,
		);
		const long = `## What's Changed\n${items.join("\n")}\n\n## New Contributors\n* @someone made their first contribution in #0\n\n${changelog}`;
		expect(long.length).toBeGreaterThan(RELEASE_BODY_LIMIT);
		const { calls, request } = api([
			{ status: 404 },
			refs("v0.0.0-alpha.2", "v0.0.0-alpha.122"),
			notes(long),
			{ status: 201 },
		]);
		await expect(
			ensureGitHubRelease({ ...base, prerelease: true, request }),
		).resolves.toBe("created");
		const sent = JSON.parse(calls[3]?.body ?? "{}").body as string;
		expect(sent.length).toBeLessThanOrEqual(RELEASE_BODY_LIMIT);
		expect(
			sent.startsWith("## What's Changed\n_Older changes are left out to fit"),
		).toBe(true);
		expect(sent).toContain("* change 3999 by @someone in #3999\n");
		expect(sent).not.toContain("* change 0 by");
		expect(sent).toContain("## New Contributors");
		expect(sent.endsWith(changelog)).toBe(true);
	});

	it("leaves notes under the limit as GitHub wrote them", () => {
		expect(releaseNotesWithinLimit("short notes")).toBe("short notes");
	});

	it("stays within the limit when there is no list to shorten", () => {
		const trimmed = releaseNotesWithinLimit("x".repeat(500), 200);
		expect(trimmed.length).toBeLessThanOrEqual(200);
		expect(releaseNotesWithinLimit("x".repeat(500), 10).length).toBe(10);
	});

	it("keeps New Contributors whole while dropping older changes", () => {
		const notes = [
			"## What's Changed",
			...Array.from({ length: 20 }, (_, i) => `* change ${i}`),
			"",
			"## New Contributors",
			"* @first made their first contribution in #1",
			"",
			"**Full Changelog**: https://example.test/compare",
		].join("\n");
		const trimmed = releaseNotesWithinLimit(notes, notes.length - 20);
		expect(trimmed.length).toBeLessThanOrEqual(notes.length - 20);
		expect(trimmed).toContain("* @first made their first contribution in #1");
		expect(trimmed).toContain("* change 19");
		expect(trimmed).not.toContain("* change 0\n");
	});

	it("keeps the end of notes it cannot shorten by whole entries", () => {
		const notes = `${"q".repeat(300)}\n* x\n${"n".repeat(300)}`;
		const trimmed = releaseNotesWithinLimit(notes, 200);
		expect(trimmed.length).toBeLessThanOrEqual(200);
		expect(trimmed.startsWith("_Older changes are left out")).toBe(true);
		expect(trimmed.endsWith("n".repeat(50))).toBe(true);
		expect(trimmed).not.toContain("q");
	});

	it("never starts the kept end inside a character", () => {
		const trimmed = releaseNotesWithinLimit("😀".repeat(200), 101);
		expect(trimmed.length).toBeLessThanOrEqual(101);
		expect(() => encodeURIComponent(trimmed)).not.toThrow();
	});

	it("finds the previous stable or SDK release", () => {
		expect(
			previousSeriesTag("v1.3.0", [
				"v1.2.9",
				"v1.2.10",
				"v1.3.0",
				"v1.3.0-rc.1",
				"v1.4.0",
			]),
		).toBe("v1.2.10");
		expect(previousSeriesTag("sdk-v0.4.0", ["sdk-v0.3.2", "cli-v0.3.9"])).toBe(
			"sdk-v0.3.2",
		);
		expect(releaseTagSeriesPrefix("sdk-v0.4.0")).toBe("sdk-v");
		expect(releaseTagSeriesPrefix("v0.0.0-alpha.731")).toBe("v");
		expect(releaseTagSeriesPrefix("latest")).toBe(undefined);
	});

	it("picks the previous tag in the same series", () => {
		expect(
			previousSeriesTag("v0.0.0-alpha.731", [
				"v0.0.0-alpha.0",
				"v0.0.0-alpha.2",
				"v0.0.0-alpha.731",
				"v0.0.0-alpha.73x",
			]),
		).toBe("v0.0.0-alpha.2");
		expect(previousSeriesTag("v0.0.0-alpha.0", ["v0.0.0-alpha.0"])).toBe(
			undefined,
		);
		expect(previousSeriesTag("latest", ["latest"])).toBe(undefined);
	});

	it("treats a release another run just made as there", async () => {
		const { request } = api([
			{ status: 404 },
			refs(),
			notes(""),
			{ status: 422, text: '{"errors":[{"code":"already_exists"}]}' },
		]);
		await expect(
			ensureGitHubRelease({ ...base, prerelease: false, request }),
		).resolves.toBe("exists");
	});

	it("names a failed notes request", async () => {
		const { request } = api([
			{ status: 404 },
			refs(),
			{ status: 500 },
			{ status: 404 },
			refs(),
			{ status: 200, text: "<html>" },
		]);
		await expect(
			ensureGitHubRelease({ ...base, prerelease: true, request, attempts: 2 }),
		).rejects.toThrow(/POST release notes: response is not JSON/);
	});

	it("names a failed tag listing", async () => {
		const { request } = api([{ status: 404 }, { status: 503 }]);
		await expect(
			ensureGitHubRelease({ ...base, prerelease: true, request, attempts: 1 }),
		).rejects.toThrow(/GET tags: HTTP 503/);
	});

	it("retries a server error, then names it", async () => {
		const { calls, request } = api([
			{ status: 502 },
			{ status: 502 },
			{ status: 502 },
		]);
		await expect(
			ensureGitHubRelease({ ...base, prerelease: true, request }),
		).rejects.toThrow(/GET release: HTTP 502/);
		expect(calls).toHaveLength(3);
	});
});

describe("as the release job runs them", () => {
	// release-tag runs these with plain `node` (type stripping only, no tsx). A
	// non-erasable construct passes vitest, which transpiles, and crashes there.
	const root = join(import.meta.dirname, "..", "..");
	const plainNode = (args: readonly string[]) =>
		spawnSync(process.execPath, ["--no-warnings", ...args], {
			cwd: root,
			encoding: "utf8",
		});

	it("loads push-release-git-tag with plain node", () => {
		const run = plainNode([
			"scripts/release/push-release-git-tag.mts",
			"--tag",
			"v0.0.0-alpha.987654",
			"--dry-run",
		]);
		expect(run.stderr).not.toMatch(/ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX/);
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout).toMatch(
			/would create signed tag v0\.0\.0-alpha\.987654/,
		);
	});

	it("signs and verifies with plain node", () => {
		const { pem } = openSshKey();
		const run = spawnSync(
			process.execPath,
			[
				"--no-warnings",
				"--input-type=module",
				"-e",
				[
					`import { parseOpenSshEd25519PrivateKey, sshSign, sshVerify } from ${JSON.stringify(join(root, "scripts/lib/ssh-sig.mts"))};`,
					"const key = parseOpenSshEd25519PrivateKey(process.env.KEY);",
					'const message = Buffer.from("payload\\n");',
					"sshVerify(message, sshSign(message, key));",
					'console.log("ok");',
				].join("\n"),
			],
			{ cwd: root, encoding: "utf8", env: { ...process.env, KEY: pem } },
		);
		expect(run.stderr).toBe("");
		expect(run.stdout.trim()).toBe("ok");
	});

	it("loads create-github-release with plain node", () => {
		const run = plainNode(["scripts/release/create-github-release.mts"]);
		expect(run.stderr).toMatch(/usage: create-github-release\.mts/);
		expect(run.status).toBe(2);
	});
});

describe("signature checks", () => {
	it("refuses a signature made for another namespace", () => {
		expect(() =>
			sshVerify(Buffer.from(ALPHA_2_PAYLOAD), ALPHA_2_SIGNATURE, "file"),
		).toThrow(/namespace git, expected file/);
	});

	it("refuses a published signing key it cannot read", () => {
		const { pem } = openSshKey();
		expect(() =>
			releaseSigningKey({
				HOBO_RELEASE_TAG_SSH_PRIVATE_KEY: pem,
				HOBO_RELEASE_TAG_SSH_SIGNING_KEY: "ssh-rsa AAAAB3Nza release@test",
			}),
		).toThrow(/expected "ssh-ed25519 <base64>"/);
	});
});

describe("keyless release tag signing", () => {
	it("signs with a fresh key each time, and the sshsig verifier accepts the result", () => {
		const first = ephemeralReleaseSigningKey();
		const second = ephemeralReleaseSigningKey();
		expect(first.publicKey).toHaveLength(32);
		expect(first.seed).toHaveLength(32);
		expect(first.publicKey.equals(second.publicKey)).toBe(false);
		const payload = "object abc\ntype commit\ntag v0.0.0-alpha.1\n\nmsg\n";
		const signature = sshSign(Buffer.from(payload), first);
		expect(() => sshVerify(Buffer.from(payload), signature)).not.toThrow();
	});

	it("makes a tag object git accepts, signed by the one-time key", () => {
		const dir = mkdtempSync(join(tmpdir(), "hobo-keyless-tag-"));
		const git = (...args: string[]) =>
			spawnSync("git", args, {
				cwd: dir,
				encoding: "utf8",
				env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
			});
		git("init", "-q");
		git(
			"-c",
			"user.email=t@example.com",
			"-c",
			"user.name=t",
			"commit",
			"-q",
			"--allow-empty",
			"-m",
			"x",
		);
		const commit = git("rev-parse", "HEAD").stdout.trim();
		const key = ephemeralReleaseSigningKey();
		const payload = tagPayload({
			commit,
			tag: "v0.0.0-alpha.987654",
			tagger:
				"github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>",
			epochSeconds: 1_700_000_000,
			message: "HoBo release v0.0.0-alpha.987654",
		});
		const object = signedTagObject(payload, key);
		const made = spawnSync("git", ["mktag"], {
			cwd: dir,
			input: object,
			encoding: "utf8",
		});
		expect(made.status, made.stderr).toBe(0);
		const signature = object.slice(payload.length);
		expect(signature).toMatch(/^-----BEGIN SSH SIGNATURE-----/u);
		expect(() => sshVerify(Buffer.from(payload), signature)).not.toThrow();
		rmSync(dir, { recursive: true, force: true });
	});

	it("publishes the public half as an allowed_signers line for git verify-tag", () => {
		const key = ephemeralReleaseSigningKey();
		const line = releaseAllowedSignersLine(key);
		expect(line).toBe(
			`41898282+github-actions[bot]@users.noreply.github.com namespaces="git" ${ed25519PublicLine(key.publicKey)}`,
		);
		for (const encoding of ["base64", "base64url", "hex"] as const) {
			expect(line).not.toContain(key.seed.toString(encoding));
		}
		const message = releaseTagMessage("v0.0.0-alpha.1", line);
		expect(message.split("\n")).toContain(line);
	});

	const hasSshKeygen =
		spawnSync("ssh-keygen", ["-?"], { encoding: "utf8" }).error === undefined;
	it.skipIf(!hasSshKeygen)(
		"git verify-tag accepts the tag with the published allowed_signers line",
		() => {
			const dir = mkdtempSync(join(tmpdir(), "hobo-keyless-verify-"));
			const git = (...args: string[]) =>
				spawnSync("git", args, {
					cwd: dir,
					encoding: "utf8",
					env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
				});
			git("init", "-q");
			git(
				"-c",
				"user.email=t@example.com",
				"-c",
				"user.name=t",
				"commit",
				"-q",
				"--allow-empty",
				"-m",
				"x",
			);
			const commit = git("rev-parse", "HEAD").stdout.trim();
			const key = ephemeralReleaseSigningKey();
			const signer = releaseAllowedSignersLine(key);
			const tag = "v0.0.0-alpha.987654";
			const object = signedTagObject(
				tagPayload({
					commit,
					tag,
					tagger:
						"github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>",
					epochSeconds: 1_700_000_000,
					message: releaseTagMessage(tag, signer),
				}),
				key,
			);
			const made = spawnSync("git", ["mktag"], {
				cwd: dir,
				input: object,
				encoding: "utf8",
			});
			expect(made.status, made.stderr).toBe(0);
			git("update-ref", `refs/tags/${tag}`, made.stdout.trim());
			const allowed = join(dir, "allowed_signers");
			writeFileSync(allowed, `${signer}\n`);
			const verified = git(
				"-c",
				`gpg.ssh.allowedSignersFile=${allowed}`,
				"verify-tag",
				tag,
			);
			expect(verified.status, verified.stderr).toBe(0);
			const stranger = releaseAllowedSignersLine(ephemeralReleaseSigningKey());
			writeFileSync(allowed, `${stranger}\n`);
			expect(
				git("-c", `gpg.ssh.allowedSignersFile=${allowed}`, "verify-tag", tag)
					.status,
			).not.toBe(0);
			rmSync(dir, { recursive: true, force: true });
		},
	);

	it("runs in the release job without an environment, attesting the signing key", () => {
		const workflow = readFileSync(
			join(
				import.meta.dirname,
				"..",
				"..",
				".github/workflows/release-hobo.yml",
			),
			"utf8",
		);
		const start = workflow.indexOf("\n  release-tag:\n");
		const job = workflow.slice(
			start,
			workflow.indexOf("\n  release-github:\n", start),
		);
		expect(job).not.toMatch(/^\s+environment:/mu);
		expect(job).not.toContain("HOBO_RELEASE_TAG_SSH");
		expect(job).toContain("id-token: write");
		expect(job).toContain("attestations: write");
		expect(job).toContain('--signer-out "$signer"');
		const attest = job.indexOf("actions/attest-build-provenance@");
		const pushStep = job.indexOf("--push");
		expect(attest).toBeGreaterThan(job.indexOf('--signer-out "$signer"'));
		expect(pushStep).toBeGreaterThan(attest);
		expect(job).toMatch(
			/actions\/attest-build-provenance@[0-9a-f]{40}\n\s+with:\n\s+subject-path: \$\{\{ steps\.tag\.outputs\.signer \}\}/u,
		);
	});
});
