#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Descriptor = Readonly<{ digest: string }>;
type Index = Readonly<{ manifests: readonly Descriptor[] }>;
type Manifest = Readonly<{
	config: Descriptor;
	layers: readonly Descriptor[];
}>;

function blob(digest: string): string {
	return join("blobs", ...digest.split(":"));
}

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

export type LayoutLoad = Readonly<{
	digest: string;
	members: readonly string[];
}>;

export function membersAfterBaseLayers(
	layout: string,
	baseLayerCount: number,
): LayoutLoad {
	const index = readJson<Index>(join(layout, "index.json"));
	if (index.manifests.length !== 1)
		throw new Error(
			`expected one image in ${layout}, found ${index.manifests.length}`,
		);
	const digest = index.manifests[0]?.digest ?? "";
	const manifest = readJson<Manifest>(join(layout, blob(digest)));
	if (manifest.layers.length <= baseLayerCount)
		throw new Error(
			`${layout} has ${manifest.layers.length} layers, not more than its base's ${baseLayerCount}`,
		);
	return {
		digest,
		members: [
			"index.json",
			"oci-layout",
			blob(digest),
			blob(manifest.config.digest),
			...manifest.layers
				.slice(baseLayerCount)
				.map((layer) => blob(layer.digest)),
		],
	};
}

function docker(args: readonly string[]): string | undefined {
	const result = spawnSync("docker", [...args], { encoding: "utf8" });
	return result.status === 0 ? result.stdout.trim() : undefined;
}

function load(layout: string, members: readonly string[]): boolean {
	const result = spawnSync(
		"sh",
		[
			"-c",
			'dir="$1"; shift; tar -C "$dir" -cf - "$@" | docker load -q',
			"sh",
			layout,
			...members,
		],
		{ stdio: ["ignore", "inherit", "inherit"] },
	);
	return result.status === 0;
}

function main(): void {
	const [layout, baseRef, tag] = process.argv.slice(2);
	if (!layout || !baseRef || !tag) {
		process.stderr.write(
			"usage: load-worker-oci-layout.mts <oci-layout> <base-image> <tag>\n",
		);
		process.exit(2);
	}
	if (
		!docker(["info", "-f", "{{.DriverStatus}}"])?.includes(
			"io.containerd.snapshotter.v1",
		)
	) {
		process.stderr.write(
			"load-worker-oci-layout: the daemon's image store cannot load an OCI layout\n",
		);
		process.exit(1);
	}
	const count = Number(
		docker(["image", "inspect", "-f", "{{len .RootFS.Layers}}", baseRef]),
	);
	const plan = membersAfterBaseLayers(layout, count);
	if (!load(layout, plan.members) && !load(layout, ["."])) process.exit(1);
	if (docker(["tag", plan.digest, tag]) === undefined) process.exit(1);
	if (docker(["image", "inspect", "-f", "{{.Id}}", tag]) !== plan.digest) {
		process.stderr.write(
			`load-worker-oci-layout: ${tag} is not ${plan.digest}\n`,
		);
		process.exit(1);
	}
}

if (process.argv[1] === import.meta.filename) main();
