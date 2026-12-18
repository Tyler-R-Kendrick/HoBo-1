import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	RELEASE_RUNTIME_DIR,
	releaseBaseImageTag,
	releaseRuntimeImageTag,
} from "../release/build-release-runtime-image.mts";
import { releaseImageBase } from "../release/stage-release-oci-app.mts";

const root = join(import.meta.dirname, "..", "..");
const inputs = {
	dockerfile: "FROM scratch\n",
	etcFiles: { passwd: "root:x:0:0\n", group: "root:x:0:\n" },
	nodeVersion: "v24.22.2",
	arch: "x64",
	stripped: true,
};

describe("release runtime image", () => {
	it("is keyed by its Dockerfile, /etc files, Node version, architecture and stripping", () => {
		const tag = releaseRuntimeImageTag(inputs);
		expect(tag).toMatch(/^hobo-runtime:[0-9a-f]{16}$/u);
		expect(releaseRuntimeImageTag({ ...inputs })).toBe(tag);
		expect(
			releaseRuntimeImageTag({ ...inputs, etcFiles: { ...inputs.etcFiles } }),
		).toBe(tag);
		for (const changed of [
			{ ...inputs, dockerfile: "FROM busybox\n" },
			{ ...inputs, etcFiles: { ...inputs.etcFiles, group: "hobo:x:1000:\n" } },
			{ ...inputs, nodeVersion: "v24.22.3" },
			{ ...inputs, arch: "arm64" },
			{ ...inputs, stripped: false },
		])
			expect(releaseRuntimeImageTag(changed)).not.toBe(tag);
	});

	it("runs release images as uid 1000 with a home directory and a shell", () => {
		const dir = join(root, RELEASE_RUNTIME_DIR);
		expect(readFileSync(join(dir, "etc", "passwd"), "utf8")).toContain(
			"hobo:x:1000:1000:hobo:/home/hobo:",
		);
		expect(readFileSync(join(dir, "etc", "group"), "utf8")).toContain(
			"hobo:x:1000:",
		);
		const dockerfile = readFileSync(join(dir, "Dockerfile"), "utf8");
		expect(dockerfile).toMatch(
			/^FROM gcr\.io\/distroless\/cc-debian13@sha256:/mu,
		);
		expect(dockerfile).toContain(
			'RUN ["/bin/busybox", "--install", "-s", "/bin"]',
		);
		expect(dockerfile).toContain("COPY node /usr/local/bin/node");
		expect(dockerfile).toContain(
			'RUN ["/bin/chown", "1000:1000", "/home/hobo"]',
		);
	});

	it("builds artifact, plugin and static-site images on a shell-only base without Node", () => {
		const dockerfile = readFileSync(
			join(root, RELEASE_RUNTIME_DIR, "Dockerfile"),
			"utf8",
		);
		const carrier = dockerfile.slice(
			dockerfile.indexOf("FROM scratch AS carrier"),
			dockerfile.indexOf("FROM gcr.io/distroless"),
		);
		expect(carrier).toContain(
			"COPY --from=static-busybox /bin/busybox /bin/busybox",
		);
		expect(carrier).not.toContain("node");
		expect(dockerfile).toMatch(
			/^FROM docker\.io\/library\/busybox:[\d.]+-musl@sha256:[0-9a-f]{64} AS static-busybox$/mu,
		);
		expect(releaseBaseImageTag(inputs, "carrier")).toBe(
			`${releaseRuntimeImageTag(inputs)}-carrier`,
		);
		expect(releaseBaseImageTag(inputs, "runtime")).toBe(
			releaseRuntimeImageTag(inputs),
		);
		expect(releaseImageBase("hobo-sdk")).toBe("carrier");
		expect(releaseImageBase("hobo-wasm-toolchain")).toBe("carrier");
		expect(releaseImageBase("hobo-cli")).toBe("runtime");
		expect(releaseImageBase("hobo-site")).toBe("carrier");
		expect(releaseImageBase("hobo-codegen")).toBe("runtime");
	});
});
