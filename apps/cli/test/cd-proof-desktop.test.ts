import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { expect, it } from "vitest";
import { observeDesktopInstallation } from "../src/cd-native-install.js";
import { fixture, ids, platforms } from "./support/desktop-install.js";

it.each(platforms)(
	"recovers a signed %s update from a lost response, rejects replay and installs a fresh correction",
	async (platform) => {
		const baseline = await fixture(platform);
		const pointer = join(baseline.target.root, "latest.json");
		const priorFeed = await readFile(pointer);
		const installed = await baseline.run();
		expect(installed).toMatchObject({
			state: "installed",
			version: "2.3.0",
			packageId: ids[platform],
		});
		const selected = await baseline.publish("2.4.0", 3);
		const reviewedFeed = await readFile(pointer);
		const { control } = selected;
		for (const fault of ["vendor", "expired-feed"]) {
			control.fault = fault;
			await expect(selected.run()).rejects.toThrow();
		}
		control.fault = "";
		await writeFile(selected.artifact, Buffer.alloc(selected.entry.length));
		await expect(selected.run()).rejects.toThrow("bytes");
		expect(control).toMatchObject({ installs: 1, version: "2.3.0" });
		await writeFile(selected.artifact, selected.entry);
		control.fault = "response";
		await expect(selected.run()).rejects.toThrow(
			"interrupted installer response",
		);
		expect(control).toMatchObject({ installs: 2, version: "2.4.0" });
		if (platform === "win32") {
			expect(await selected.run()).toMatchObject({ state: "pending-reboot" });
			control.boot = "boot-2";
		}
		control.fault = "health";
		await expect(selected.run()).rejects.toThrow("health");
		control.fault = "";
		const receipt = await selected.run();
		expect(receipt).toMatchObject({
			state: "installed",
			version: "2.4.0",
			packageId: ids[platform],
			evidence: expect.stringMatching(/^sha256:/),
		});
		const observed = await observeDesktopInstallation(
			selected.target,
			{ ...selected.input, write: false },
			selected.trust,
		);
		expect(observed).toEqual(receipt);
		expect(sha256Digest(await readFile(selected.artifact))).toBe(
			selected.input.freight,
		);
		await writeFile(pointer, priorFeed);
		await expect(baseline.run()).rejects.toThrow("rollback");
		await writeFile(pointer, reviewedFeed);
		control.fault = "revoked";
		await expect(selected.run()).rejects.toThrow();
		expect(control.installs).toBe(2);
		const correction = await baseline.publish("2.4.1", 4);
		control.fault = "";
		expect(await correction.run()).toMatchObject({
			state: "installed",
			version: "2.4.1",
			packageId: ids[platform],
		});
		expect(control.installs).toBe(3);
	},
);
