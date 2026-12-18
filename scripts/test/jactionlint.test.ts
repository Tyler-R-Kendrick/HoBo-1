import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
	ensureJactionlint,
	JACTIONLINT_ARCHIVES,
	JACTIONLINT_VERSION,
	jactionlintArchiveFor,
	jactionlintCacheRoot,
	sha256Of,
} from "../ci/jactionlint.mts";

const ROOT = join(import.meta.dirname, "..", "..");
const TARGET = "linux-x64";

function fakeRelease(work: string): Uint8Array {
	const contents = join(work, "contents");
	mkdirSync(contents, { recursive: true });
	writeFileSync(
		join(contents, "jactionlint"),
		'#!/bin/sh\necho fake jactionlint "$@"\n',
	);
	writeFileSync(join(contents, "LICENSE.txt"), "MIT\n");
	const archive = join(work, "release.tar.gz");
	execFileSync("tar", [
		"-czf",
		archive,
		"-C",
		contents,
		"jactionlint",
		"LICENSE.txt",
	]);
	return readFileSync(archive);
}

describe("the jactionlint pin", () => {
	it("pins one checksummed release archive per supported runner platform", () => {
		assert.deepEqual(Object.keys(JACTIONLINT_ARCHIVES).sort(), [
			"darwin-arm64",
			"darwin-x64",
			"linux-arm64",
			"linux-x64",
		]);
		for (const archive of Object.values(JACTIONLINT_ARCHIVES)) {
			assert.match(
				archive.name,
				new RegExp(
					`^jactionlint_${JACTIONLINT_VERSION.replaceAll(".", "\\.")}_(linux|darwin)_(amd64|arm64)\\.tar\\.gz$`,
				),
			);
			assert.match(archive.sha256, /^[0-9a-f]{64}$/);
		}
	});

	it("refuses a platform that has no pin", () => {
		assert.throws(
			() => jactionlintArchiveFor("win32-x64"),
			/not pinned for win32-x64/,
		);
	});

	it("caches under XDG_CACHE_HOME when it is absolute, else ~/.cache", () => {
		assert.equal(
			jactionlintCacheRoot({ XDG_CACHE_HOME: "/x" }),
			"/x/hobo-jactionlint",
		);
		assert.equal(
			jactionlintCacheRoot({ XDG_CACHE_HOME: "relative", HOME: "/h" }),
			"/h/.cache/hobo-jactionlint",
		);
	});
});

describe("ensureJactionlint", () => {
	let work = "";
	let release: Uint8Array = new Uint8Array();

	before(() => {
		work = mkdtempSync(join(tmpdir(), "hobo-jactionlint-"));
		release = fakeRelease(work);
	});

	after(() => {
		rmSync(work, { recursive: true, force: true });
	});

	it("downloads the pinned archive once, unpacks only the binary, and reuses the cache", async () => {
		const cacheRoot = join(work, "cache-ok");
		const archives = {
			[TARGET]: { name: "release.tar.gz", sha256: sha256Of(release) },
		};
		const asked: string[] = [];
		const fetchBytes = async (url: string) => {
			asked.push(url);
			return release;
		};

		const binary = await ensureJactionlint({
			target: TARGET,
			cacheRoot,
			fetchBytes,
			archives,
			releaseUrl: "https://example.invalid/v0",
		});
		assert.equal(binary, join(cacheRoot, sha256Of(release), "jactionlint"));
		assert.deepEqual(readdirSync(join(cacheRoot, sha256Of(release))), [
			"jactionlint",
		]);
		assert.equal(
			execFileSync(binary, ["-x"], { encoding: "utf8" }),
			"fake jactionlint -x\n",
		);
		assert.deepEqual(asked, ["https://example.invalid/v0/release.tar.gz"]);

		const again = await ensureJactionlint({
			target: TARGET,
			cacheRoot,
			fetchBytes,
			archives,
		});
		assert.equal(again, binary);
		assert.equal(asked.length, 1);
		assert.deepEqual(readdirSync(cacheRoot), [sha256Of(release)]);
	});

	it("refuses bytes that do not match the pin and caches nothing", async () => {
		const cacheRoot = join(work, "cache-bad");
		const archives = {
			[TARGET]: { name: "release.tar.gz", sha256: "0".repeat(64) },
		};
		await assert.rejects(
			ensureJactionlint({
				target: TARGET,
				cacheRoot,
				fetchBytes: async () => release,
				archives,
			}),
			/has sha256 [0-9a-f]{64}, but the pin is 0{64}/,
		);
		assert.equal(existsSync(cacheRoot), false);
	});

	it("refuses an archive without the binary and leaves no staging directory", async () => {
		const contents = join(work, "empty");
		mkdirSync(contents, { recursive: true });
		writeFileSync(join(contents, "README.md"), "no binary\n");
		const tarball = join(work, "empty.tar.gz");
		execFileSync("tar", ["-czf", tarball, "-C", contents, "README.md"]);
		const bytes = readFileSync(tarball);
		const cacheRoot = join(work, "cache-empty");
		await assert.rejects(
			ensureJactionlint({
				target: TARGET,
				cacheRoot,
				fetchBytes: async () => bytes,
				archives: {
					[TARGET]: { name: "empty.tar.gz", sha256: sha256Of(bytes) },
				},
			}),
			/could not unpack jactionlint from empty\.tar\.gz/,
		);
		assert.deepEqual(readdirSync(cacheRoot), []);
	});
});

describe("the jactionlint configuration and gate", () => {
	const config = readFileSync(
		join(ROOT, ".github", "jactionlint.yaml"),
		"utf8",
	);

	it("declares the fleet's self-hosted runner labels", () => {
		const declared = [...config.matchAll(/^ {4}- (hobo[\w-]*)$/gmu)].map(
			(match) => match[1],
		);
		assert.deepEqual(declared.sort(), [
			"hobo",
			"hobo-agent37",
			"hobo-arc",
			"hobo-local-host",
			"hobo-trunk",
		]);
	});

	it("limits known syntax exceptions to their workflows", () => {
		assert.match(config, /^profile: correctness$/mu);
		assert.deepEqual(
			[...config.matchAll(/^ {2}(\S+):$/gmu)].map((match) => match[1]),
			["labels", ".github/workflows/hobo-ci.yml"],
		);
		assert.equal((config.match(/^ {6}- '/gmu) ?? []).length, 2);
	});

	it("runs in the CI fabric contract guard lane, which the attested plan runs", () => {
		const lane = readFileSync(
			join(ROOT, "scripts", "ci", "lanes", "ci-guard.sh"),
			"utf8",
		);
		assert.match(
			lane,
			/^node --experimental-strip-types --no-warnings scripts\/ci\/jactionlint\.mts$/mu,
		);
		const plan: {
			jobs: {
				id: string;
				lanes?: string[];
				steps: { name?: string; run?: string; local: string }[];
			}[];
		} = JSON.parse(
			readFileSync(join(ROOT, "scripts", "ci", "attested-jobs.json"), "utf8"),
		);
		const guard = plan.jobs.find((job) => job.id === "ci-guard");
		assert.deepEqual(guard?.lanes, ["ci-guard"]);
		assert.equal(
			guard?.steps.find((step) => step.name === "Run lanes")?.local,
			"run",
		);
	});
});
