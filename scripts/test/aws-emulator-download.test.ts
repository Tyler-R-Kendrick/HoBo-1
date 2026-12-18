import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import { downloadAwsEmulatorPackage } from "../../packages/internal/providers/cloud/aws-yard/test/aws-emulator-download.mts";

it("assembles the complete range set in byte order regardless of completion order", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ minLength: 1, maxLength: 250 }),
			async (bytes) => {
				const dir = await mkdtemp(join(tmpdir(), "hobo-aws-download-test-"));
				const archive = join(dir, "package.deb");
				const ranges: string[] = [];
				let inFlight = 0;
				let peakInFlight = 0;
				try {
					const download = downloadAwsEmulatorPackage(
						"",
						archive,
						bytes.length,
						async (range, path, expectedBytes) => {
							inFlight += 1;
							peakInFlight = Math.max(peakInFlight, inFlight);
							ranges.push(range);
							const [start, end] = range.split("-").map(Number);
							await delay(8 - ranges.length);
							const payload = bytes.slice(start, (end ?? -1) + 1);
							assert.equal(payload.length, expectedBytes);
							await writeFile(path, payload);
							inFlight -= 1;
							return `bytes ${range}/${bytes.length}`;
						},
					);
					await download;
					assert.equal(ranges.length, new Set(ranges).size);
					assert.ok(ranges.length <= 8);
					assert.equal(peakInFlight, ranges.length);
					assert.deepEqual(new Uint8Array(await readFile(archive)), bytes);
					assert.deepEqual(await readdir(dir), ["package.deb"]);
				} finally {
					await rm(dir, { recursive: true, force: true });
				}
			},
		),
	);
});

it("rejects mutated range responses and removes partial downloads", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 0, max: 7 }),
			fc.constantFrom(
				"ignored-range",
				"wrong-range",
				"wrong-total",
				"truncated-body",
				"failed-request",
			),
			async (mutationIndex, mutation) => {
				const dir = await mkdtemp(join(tmpdir(), "hobo-aws-download-test-"));
				try {
					const size = 64;
					await assert.rejects(
						downloadAwsEmulatorPackage(
							"",
							join(dir, "package.deb"),
							size,
							async (range, path) => {
								const changed = range.startsWith(`${mutationIndex * 8}-`);
								if (changed && mutation === "failed-request")
									throw new Error("request failed");
								await writeFile(
									path,
									new Uint8Array(
										changed && mutation === "truncated-body" ? 7 : 8,
									),
								);
								if (changed && mutation === "ignored-range") return "";
								if (changed && mutation === "wrong-range")
									return `bytes ${size}-${size + 7}/${size}`;
								return `bytes ${range}/${changed && mutation === "wrong-total" ? size + 1 : size}`;
							},
						),
						/incomplete or mismatched|request failed/u,
					);
					assert.deepEqual(await readdir(dir), []);
				} finally {
					await rm(dir, { recursive: true, force: true });
				}
			},
		),
	);
});
