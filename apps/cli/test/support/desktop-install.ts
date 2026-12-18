import { generateKeyPairSync, sign } from "node:crypto";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo/cd-core/boundary";
import { expect, onTestFinished } from "vitest";
import { updateTarget } from "../../src/cd-desktop.js";
import type { MachineRelease } from "../../src/cd-machine.js";
import {
	type DesktopInstallationHost,
	observeDesktopInstallation,
} from "../../src/cd-native-install.js";
import type { DesktopPlatform } from "../../src/cd-native-os.js";
import type { DesktopFeedTrust } from "../../src/cd-release-feed.js";
import {
	type FeedRelease,
	identity,
	pinnedRoot,
} from "../../src/cd-release-keys.js";

export const platforms = ["darwin", "win32", "linux"] as const;
const now = Date.UTC(2026, 10, 12);
function key() {
	const pair = generateKeyPairSync("ed25519");
	return {
		pem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
		id: sha256Digest(pair.publicKey.export({ type: "spki", format: "der" })),
		sign: (digest: string) =>
			`ed25519:${sign(null, Buffer.from(digest), pair.privateKey).toString("base64")}`,
	};
}
const extensions = { darwin: "pkg", win32: "msi", linux: "deb" };
export const ids = {
	darwin: "org.example.checkout",
	win32: "{A0123456-1111-2222-3333-000000000000}",
	linux: "checkout",
};
const vendors = {
	darwin: "TEAM123456",
	win32: "A".repeat(40),
	linux: "distribution-key",
};
const proofs = {
	darwin: { platform: "darwin", developerIdInstaller: true, notarized: true },
	win32: {
		platform: "win32",
		authenticode: "trusted-chain",
		revocation: "good",
	},
	linux: {
		platform: "linux",
		signature: "signed-package",
		dependencies: "satisfied",
	},
} as const;

export async function fixture(
	platform: DesktopPlatform["platform"],
	extension = extensions[platform],
) {
	const base = await realpath(await mkdtemp(join(tmpdir(), "desktop-os-")));
	onTestFinished(() => rm(base, { recursive: true, force: true }));
	const root = join(base, "feed"),
		stateRoot = join(base, "machine");
	await mkdir(root);
	await mkdir(stateRoot, { mode: 0o700 });
	const feedKey = key(),
		authority = key();
	const packageId = ids[platform],
		vendor = vendors[platform];
	const control = {
		fault: "",
		boot: "boot-1",
		version: "",
		reboot: false,
		installs: 0,
		probes: 0,
		grants: 0,
	};
	const calls: string[] = [];
	async function publish(version: string, sequence: number) {
		const app = "checkout",
			file = `checkout.${extension}`;
		const entry = Buffer.from(`verified-${version}-${file}`);
		const digest = sha256Digest(entry);
		const input: MachineRelease = {
			app: {
				spec: {
					schemaVersion: "hobo.application/v1",
					kind: "desktop",
					version,
					bindle: app,
					platform,
					arch: "x64",
					entry: file,
					files: [file],
				},
				files: new Map([[file, entry]]),
				entry,
			},
			freight: digest,
			owner: JSON.stringify(["north", "camp", app]),
			fence: 3n,
			signal: new AbortController().signal,
			write: true,
		};
		const policy = {
			channel: "stable",
			platformSigner: vendor,
			additionalKeys: [],
			threshold: 1,
			rootExpiresAt: now + 2000,
		};
		const target = updateTarget.parse({
			type: "desktop-update",
			root,
			stateRoot,
			sequence,
			publicKeyPem: feedKey.pem,
			packageId,
			policy,
		});
		const release: FeedRelease = {
			schema: "hobo.desktop-update/v2",
			tenant: identity("north"),
			app,
			platform,
			arch: "x64",
			channel: "stable",
			platformSigner: vendor,
			sequence,
			operationId: `release-${sequence}`,
			version,
			size: entry.length,
			digest,
			freight: digest,
			file: `${digest.slice(7)}.${extension}`,
			expiresAt: now + 1000,
			keyGeneration: 1,
			rootDigest: identity(pinnedRoot(feedKey.pem, policy)),
		};
		const artifact = join(root, release.file);
		await writeFile(artifact, entry);
		await writeFile(
			join(root, "latest.json"),
			canonicalJson({
				release,
				signatures: [
					{ key: feedKey.id, value: feedKey.sign(identity(release)) },
				],
				rotations: [],
			}),
		);
		const success = (stdout = "") => ({ code: 0, stdout, stderr: "" });
		const missing = (stderr: string) => ({ code: 1, stderr, stdout: "" });
		const os: DesktopPlatform = {
			platform,
			arch: "x64",
			async run({ program, args }) {
				calls.push(program);
				if (
					args.includes("--pkg-info") ||
					program.endsWith("reg.exe") ||
					program === "/usr/bin/dpkg-query"
				) {
					if (control.installs && control.fault === "readback")
						throw new Error("interrupted product readback");
					const found = control.version;
					if (platform === "darwin")
						return found
							? success(`package-id: ${packageId}\nversion: ${found}`)
							: missing(`No receipt for '${packageId}' found at '/'.`);
					if (platform === "win32")
						return found
							? success(
									`${args[1]?.replace("HKLM", "HKEY_LOCAL_MACHINE")}\n DisplayVersion    REG_SZ    ${found}`,
								)
							: missing(
									"ERROR: The system was unable to find the specified registry key or value.",
								);
					return found
						? success(`${packageId}\tinstall ok installed\t${found}`)
						: missing(`dpkg-query: no packages found matching ${packageId}`);
				}
				if (control.fault === "verification")
					throw new Error("interrupted verification");
				if (program.endsWith("pkgutil"))
					return success(`1. Developer ID Installer: Checkout (${vendor})`);
				if (program.endsWith("spctl")) return success();
				if (program.endsWith("xcrun"))
					return control.fault === "notarization"
						? missing("not stapled")
						: success();
				if (program.endsWith("signtool.exe"))
					return control.fault === "chain"
						? missing("revoked")
						: success(`SHA1 hash: ${vendor}`);
				if (program.endsWith("dpkg-deb"))
					return success(
						`Package: ${packageId}\nVersion: ${version}\nArchitecture: amd64`,
					);
				if (args.includes("--no-act"))
					return control.fault === "dependency"
						? missing("unsatisfied")
						: success();
				const path = args.find((arg) => arg.endsWith(`.${extension}`));
				if (!path) throw new Error("Expected a verified package path.");
				expect(await readFile(path)).toEqual(entry);
				if (platform === "linux")
					expect(args).toEqual(["--refuse-downgrade", "--install", path]);
				if (platform === "win32")
					expect(args).toEqual(["/i", path, "/qn", "/norestart"]);
				if (platform === "darwin")
					expect(args).toEqual(["-pkg", path, "-target", "/"]);
				control.installs++;
				if (control.fault === "unknown") throw new Error("unknown outcome");
				control.version = version;
				if (control.fault === "response")
					throw new Error("interrupted installer response");
				return control.reboot ? { ...success(), code: 3010 } : success();
			},
		};
		const installation: DesktopInstallationHost = {
			deviceId: "machine-1",
			stateRoot,
			platform: os,
			publicKeyPem: authority.pem,
			sdkVersion: "10.0.22621.0",
			bootId: async () => control.boot,
			async authorize(subject) {
				control.grants++;
				const grant = {
					schema: "hobo.desktop-install/v1",
					allowed: true,
					revoked: false,
					subject: identity({
						...subject,
						deviceId: control.fault === "device" ? "wrong" : "machine-1",
						vendor: control.fault === "vendor" ? "other" : vendor,
						packageId,
						digest,
						version,
					}),
					issuedAt: now - 1,
					expiresAt:
						control.fault === "expired" ||
						(control.fault === "revoked-before-write" && control.grants > 1)
							? now
							: now + 1000,
					proof: proofs[platform],
				} as const;
				return {
					grant,
					signature: (control.fault === "signature" ? feedKey : authority).sign(
						identity(grant),
					),
				};
			},
			async probe(subject) {
				control.probes++;
				return {
					deviceId: subject.deviceId,
					packageId,
					version,
					launched: true,
					healthy: control.fault !== "health",
					observedAt: now,
				};
			},
		};
		const trust: DesktopFeedTrust = {
			tenant: "north",
			installation,
			now: () => (control.fault === "expired-feed" ? now + 1001 : now),
			async read({ tenant }) {
				return {
					tenant,
					platformSigner: vendor,
					revoked: control.fault === "revoked",
					revokedKeys: [],
					assurance: {
						level: "producer-verified",
						digest,
						verifiedAt: now - 1,
						expiresAt: now + 2000,
						provenance: { signerIdentity: "ci" },
					},
					retention: { digest, digests: [digest] },
				};
			},
		};
		const run = () => observeDesktopInstallation(target, input, trust);
		return {
			control,
			calls,
			run,
			input,
			target,
			trust,
			installation,
			entry,
			artifact,
		};
	}

	return { ...(await publish("2.3.0", 2)), publish };
}
