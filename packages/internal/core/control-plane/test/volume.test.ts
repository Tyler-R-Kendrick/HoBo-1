import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openVolumeStore, type VolumeSpec } from "../src/recovery/index.js";

const spec: VolumeSpec = {
	id: "media",
	origin: "created",
	region: "west",
	access: "exclusive",
	backupPolicy: "daily",
	monthlyMicros: 250000,
};
const host = { region: "west", persistent: true, workload: "web" };
const marker = Uint8Array.of(1, 2, 3);

it("fences racing owners and retains the same bytes across restart, replacement and teardown", ({
	onTestFinished,
}) => {
	const folder = mkdtempSync(join(tmpdir(), "volume-"));
	const path = join(folder, "partition.db");
	const a = openVolumeStore(path, "a");
	const b = openVolumeStore(path, "b");
	const other = openVolumeStore(path, "a");
	onTestFinished(() => {
		a.close();
		b.close();
		other.close();
		rmSync(folder, { force: true, recursive: true });
	});
	const original = a.allocate(spec);
	expect(other.allocate(spec)).toEqual(original);
	expect(() => a.mount(spec.id, { ...host, persistent: false }, 1)).toThrow(
		"persistent",
	);
	expect(() => a.mount(spec.id, { ...host, region: "east" }, 1)).toThrow(
		"region",
	);
	const first = a.mount(spec.id, host, 1);
	expect(() => other.mount(spec.id, { ...host, workload: "bad" }, 1)).toThrow();
	expect(other.mount(spec.id, host, 1)).toEqual(first);
	a.write(spec.id, first.revision, "web", "photo", marker);
	b.allocate(spec);
	const isolated = b.mount(spec.id, host, 1);
	expect(b.read(spec.id, isolated.revision, "web", "photo")).toBeUndefined();
	let state = a.transition(spec.id, first.revision, "pause");
	expect(state.monthlyMicros).toBe(250000);
	expect(() => a.read(spec.id, state.revision, "web", "photo")).toThrow();
	state = a.transition(spec.id, state.revision, "resume");
	for (const workload of ["blue", "green"]) {
		const detached = a.transition(spec.id, state.revision, "detach");
		state = other.mount(spec.id, { ...host, workload }, detached.revision);
		expect(other.read(spec.id, state.revision, workload, "photo")).toEqual(
			marker,
		);
		expect(() =>
			a.write(spec.id, first.revision, "web", "photo", marker),
		).toThrow("Stale");
	}
	expect(a.transition(spec.id, state.revision, "teardown")).toMatchObject({
		phase: "retained",
		monthlyMicros: 250000,
		backupPolicy: "daily",
	});
	const adopted = a.allocate({ ...spec, id: "external", origin: "adopted" });
	expect(() => a.previewRemoval(adopted.id)).toThrow("created");
	const confirmation = a.previewRemoval(spec.id).confirmation;
	expect(() => a.remove(spec.id, `${confirmation}x`)).toThrow("Confirm");
	const reopened = openVolumeStore(path, "a");
	try {
		expect(reopened.remove(spec.id, confirmation)).toEqual([adopted]);
	} finally {
		reopened.close();
	}
	expect(() => a.allocate(spec)).toThrow("No retained volume");
	expect(b.inventory()).toHaveLength(1);
});
