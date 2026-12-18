import { rm, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { applyDesktopUpdate } from "../src/cd-desktop.js";
import {
	desktopInstallReceipt,
	observeDesktopInstallation,
} from "../src/cd-native-install.js";
import { identity } from "../src/cd-release-keys.js";
import { fixture, ids, platforms } from "./support/desktop-install.js";

describe("controlled native installation", () => {
	it("binds signed post-install evidence to the reviewed operation and rechecks enrollment after launch", async () => {
		const f = await fixture("linux");
		const ref = {
			operationId: identity("install"),
			requestDigest: identity("reviewed"),
			fence: f.input.fence,
		};
		const targetId = identity("target");
		async function guard() {
			f.input.signal.throwIfAborted();
		}
		const issue = (trust = f.trust) =>
			desktopInstallReceipt(f.target, f.input, trust, ref, targetId, guard);
		const installation = f.installation;
		await expect(
			issue({
				...f.trust,
				installation: {
					...installation,
					async probe(...args) {
						const result = await installation.probe(...args);
						f.control.fault = "expired";
						return result;
					},
				},
			}),
		).rejects.toThrow("enrollment");
		f.control.fault = "";
		const receipt = await issue();
		const proof = await f.run();
		if (proof.state !== "installed") throw new Error("Missing OS readback.");
		expect(receipt).toBe(
			identity([
				"hobo.desktop-handoff/v1",
				ref.operationId,
				ref.requestDigest,
				targetId,
				ref.fence.toString(),
				proof.operation,
				proof.state,
				proof.evidence,
			]),
		);
		ref.operationId = identity("other");
		expect(await issue()).not.toBe(receipt);
		expect(f.control.installs).toBe(1);
	});
	it.each(platforms)(
		"verifies a signed %s package, reads the OS receipt and checks launch health",
		async (platform) => {
			const f = await fixture(platform);
			expect(
				await applyDesktopUpdate(
					f.target,
					{ ...f.input, write: false },
					undefined,
					f.trust,
				),
			).toBe(false);
			expect(f.control.installs).toBe(0);
			expect(
				await applyDesktopUpdate(f.target, f.input, undefined, f.trust),
			).toBe(true);
			expect(await f.run()).toMatchObject({
				state: "installed",
				packageId: ids[platform],
				version: "2.3.0",
				evidence: expect.stringMatching(/^sha256:/),
			});
			expect(f.control).toMatchObject({ installs: 1, probes: 2 });
			expect(
				f.calls.every(
					(file) => !file.includes("sh.exe") && !file.includes("apt"),
				),
			).toBe(true);
		},
	);
	it("resumes Windows observation only after a new boot", async () => {
		const f = await fixture("win32");
		f.control.reboot = true;
		expect((await f.run()).state).toBe("pending-reboot");
		expect((await f.run()).state).toBe("pending-reboot");
		expect(f.control.probes).toBe(0);
		f.control.boot = "boot-2";
		expect((await f.run()).state).toBe("installed");
		expect(f.control.installs).toBe(1);
	});
	it.each(
		platforms.flatMap((platform) =>
			["download", "verification", "response", "readback"].map((fault) => ({
				platform,
				fault,
			})),
		),
	)(
		"recovers $platform after interrupted $fault without duplicate installation",
		async ({ platform, fault }) => {
			const f = await fixture(platform);
			f.control.fault = fault;
			if (fault === "download") await rm(f.artifact);
			await expect(f.run()).rejects.toThrow();
			expect(f.control.installs).toBe(
				["download", "verification"].includes(fault) ? 0 : 1,
			);
			if (fault === "download") await writeFile(f.artifact, f.entry);
			if (platform === "win32" && fault === "response") {
				expect((await f.run()).state).toBe("pending-reboot");
				f.control.boot = "restarted";
			}
			f.control.fault = "";
			expect((await f.run()).state).toBe("installed");
			expect(f.control.installs).toBe(1);
		},
	);
	it.each([
		"vendor",
		"device",
		"expired",
		"revoked",
		"revoked-before-write",
		"signature",
		"dependency",
		"chain",
		"notarization",
		"downgrade",
	])("rejects %s before installation", async (fault) => {
		const f = await fixture(
			fault === "chain"
				? "win32"
				: fault === "notarization"
					? "darwin"
					: "linux",
		);
		f.control.fault = fault;
		if (fault === "downgrade") f.control.version = "3.0.0";
		await expect(f.run()).rejects.toThrow();
		expect(f.control.installs).toBe(0);
	});
	it.each([
		["linux", "rpm"],
		["linux", "AppImage"],
		["darwin", "dmg"],
		["win32", "exe"],
	] as const)("marks %s %s download-only", async (platform, extension) => {
		const f = await fixture(platform, extension);
		expect((await f.run()).state).toBe("download-only");
		expect(f.calls).toEqual([]);
	});
	it("refuses unregistered installation, architecture drift and corrupted bytes", async () => {
		const f = await fixture("linux");
		await expect(applyDesktopUpdate(f.target, f.input)).rejects.toThrow();
		const { installation, ...feedOnly } = f.trust;
		await expect(
			applyDesktopUpdate(f.target, f.input, undefined, feedOnly),
		).rejects.toThrow();
		if (!installation?.platform)
			throw new Error("Missing installation fixture.");
		const platform = { ...installation.platform, arch: "arm64" as const };
		await expect(
			observeDesktopInstallation(f.target, f.input, {
				...f.trust,
				installation: { ...installation, platform },
			}),
		).rejects.toThrow();
		await writeFile(f.artifact, Buffer.alloc(f.entry.length));
		await expect(f.run()).rejects.toThrow();
		expect(f.control.installs).toBe(0);
	});
	it("rejects a foreign owner, substituted product and stale fence", async () => {
		const f = await fixture("linux");
		await expect(
			observeDesktopInstallation(
				f.target,
				{ ...f.input, owner: JSON.stringify(["other", "camp", "checkout"]) },
				f.trust,
			),
		).rejects.toThrow();
		await expect(
			observeDesktopInstallation(
				{ ...f.target, packageId: "other" },
				f.input,
				f.trust,
			),
		).rejects.toThrow();
		expect(f.control.installs).toBe(0);
		expect((await f.run()).state).toBe("installed");
		await expect(
			observeDesktopInstallation(f.target, { ...f.input, fence: 1n }, f.trust),
		).rejects.toThrow();
		expect(f.control.installs).toBe(1);
	});
	it("holds an ambiguous effect and resumes independent health checks without a retry", async () => {
		const f = await fixture("linux");
		f.control.fault = "unknown";
		await expect(f.run()).rejects.toThrow();
		expect((await f.run()).state).toBe("pending");
		f.control.version = "2.3.0";
		f.control.fault = "health";
		await expect(f.run()).rejects.toThrow("health");
		f.control.fault = "";
		expect((await f.run()).state).toBe("installed");
		expect(f.control.installs).toBe(1);
	});
});
