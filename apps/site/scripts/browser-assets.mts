import { copyFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { build } from "esbuild";

const load = createRequire(import.meta.url);
const out = "public/examples/browser";
mkdirSync(out, { recursive: true });
await build({
	entryPoints: {
		probe: "src/lib/examples/browser/probe.worker.ts",
		github: "src/lib/examples/live/github/github.worker.ts",
		workerd: "src/lib/examples/browser/workerd.worker.ts",
		native: "src/lib/examples/browser/native.worker.ts",
		model: "src/lib/examples/browser/model.worker.ts",
		state: "src/lib/examples/browser/state.worker.ts",
	},
	outdir: out,
	platform: "browser",
	bundle: true,
	format: "esm",
	target: "es2022",
	minify: true,
});
copyFileSync(
	join(
		dirname(load.resolve("@sqlite.org/sqlite-wasm/package.json")),
		"dist/sqlite3.wasm",
	),
	join(out, "sqlite3.wasm"),
);

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const linux = dirname(load.resolve("unkernel/package.json"));
for (const file of ["LICENSE", "LICENSE-MIT", "THIRD-PARTY.md"])
	copyFileSync(join(linux, file), join(out, "unkernel-" + file + ".txt"));
copyFileSync(join(linux, "dist/unkernel.wasm"), join(out, "unkernel.wasm"));
await build({
	entryPoints: ["src/lib/examples/browser/linux.worker.ts"],
	outfile: out + "/linux.js",
	platform: "browser",
	bundle: true,
	format: "esm",
	target: "es2022",
	minify: true,
});
const archive = out + "/busybox.tgz";
const expected =
	"61debed77f7e72fe616a3e1979fb25c09fd55c1ef465ff2e3dfb0d7a9d52e96b";
const valid = (input: Uint8Array) =>
	createHash("sha256").update(input).digest("hex") === expected;
if (!existsSync(archive) || !valid(readFileSync(archive))) {
	const auth = await fetch(
		"https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/busybox:pull",
	);
	const { token } = await auth.json();
	const image = await fetch(
		"https://registry-1.docker.io/v2/library/busybox/blobs/sha256:" + expected,
		{ headers: { authorization: "Bearer " + token } },
	);
	const bytes = new Uint8Array(await image.arrayBuffer());
	if (!valid(bytes))
		throw new Error("Could not verify the BusyBox 1.37.0-musl ARM64 layer");
	writeFileSync(archive, bytes);
}

async function fetchPinned(name: string, url: string, digest: string) {
	const cache = "node_modules/.cache/hobo-demo";
	mkdirSync(cache, { recursive: true });
	const path = join(name === "libc.deb" ? cache : out, name);
	const value = existsSync(path)
		? readFileSync(path)
		: Buffer.from(await (await fetch(url)).arrayBuffer());
	if (createHash("sha256").update(value).digest("hex") !== digest)
		throw new Error("Could not verify " + name);
	if (!existsSync(path)) writeFileSync(path, value);
	return value;
}
await fetchPinned(
	"root.pem",
	"https://letsencrypt.org/certs/isrgrootx1.pem",
	"22b557a27055b33606b6559f37703928d3e4ad79f110b407d04986e1843543d1",
);
const deb = await fetchPinned(
	"libc.deb",
	"https://deb.debian.org/debian/pool/main/g/glibc/libc6_2.36-9+deb12u14_arm64.deb",
	"01f4330719fd4f65580e16ea5a0527f372fca750e8f588d26deaf09f2d3b1cf4",
);
const header = deb.indexOf("data.tar.xz ");
if (header < 0) throw new Error("Missing glibc runtime files");
const length = Number(deb.toString("ascii", header + 48, header + 58).trim());
writeFileSync(
	join(out, "runtime.tar.xz"),
	deb.subarray(header + 60, header + 60 + length),
);
