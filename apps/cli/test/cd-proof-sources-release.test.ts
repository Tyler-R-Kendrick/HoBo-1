import { channel } from "node:diagnostics_channel";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	FreightSourceRecordSchema,
	SelectionStrategy,
	SubscriptionKind,
} from "@hobo/cd-core";
import { readArchive, sha256Digest } from "@hobo/cd-core/artifacts";
import { projectReleaseUpgrade } from "@hobo/cd-core/compose";
import { verifyApplicationContent } from "@hobo/cd-core/ingest";
import { expect, it } from "vitest";
import { stageReleaseApplication } from "../src/cd-release-sources.js";
import { published, releaseFixture } from "./support/cd-release-inputs.js";
import { verifyRetainedDeployment } from "./support/cd-source-restore.js";
import { index, servePublishedSources } from "./support/cd-source-server.js";

const freight =
	"sha256:fd9ce5e0a539cd7f05c95f5281a043c6f7953935f8b14af70d1cfdb0343ead9f";
const closure =
	"sha256:7a092fd01cd05dda63f0feaea1189625eb52202d6745929d881dd5e0678c23d6";
const original =
	"sha256:2826ebf9e855a12a750d82ec9135a1b308f5c1f16f739b315ffdd84d936d738a";
const release =
	"sha256:9b4626d2ea455e10e62bc5efa98b98a4b3ee60e5926960e36b5e5b6712dd32b8";
const requests = { oci: 6, npm: 2, git: 9, s3: 1, https: 2, github: 4, ci: 3 };

const repoll = { oci: 4, npm: 2, git: 8, s3: 1, https: 1, github: 3, ci: 0 };
const sources = ["oci", "npm", "git", "s3", "https", "github", "ci"] as const;
const phases = ["cold", "warm", "corrupt"] as const;
it.each(
	sources.flatMap((family) => phases.map((phase) => ({ family, phase }))),
)(
	"qualifies $family ($phase) over a private protocol listener",
	async ({ family, phase }) => {
		const server = await servePublishedSources();
		const home = await mkdtemp(join(tmpdir(), "hobo-proof-"));
		const processes = channel("child_process");
		const network = channel("undici:request:create");
		let requestsSent = 0;
		const sent = () => {
			requestsSent++;
		};
		network.subscribe(sent);
		let spawned = 0;
		const started = () => {
			spawned++;
		};
		processes.subscribe(started);
		try {
			const fixture = await releaseFixture(
				home,
				family,
				false,
				server.transfer,
			);
			const { runtime, id, submit, state, digest } = fixture;
			const { cd } = runtime;
			const stage = () => stageReleaseApplication(runtime, id, "web");
			try {
				expect(await cd.artifacts.has(digest)).toBe(false);
				expect(digest).toBe(original);
				if (family === "https") {
					const source = create(FreightSourceRecordSchema, {
						name: "shop",
						bindle: "shop",
						subscriptions: [
							{
								name: "web",
								kind: SubscriptionKind.HTTP_INDEX,
								locator: index,
								selection: SelectionStrategy.SEMVER,
								artifactKind: ArtifactKind.STATIC_ASSETS,
							},
						],
					});
					expect((await cd.sources.define(source, runtime.ctx)).ok).toBe(true);
					const polled = await cd.sources.poll(source.name, runtime.ctx);
					if (!polled.ok) throw new Error(JSON.stringify(polled.reasons));
					expect(polled.value).toHaveLength(1);
					expect(server.reads[0]).toBe(`GET ${index}`);
				}
				const record = await submit();
				if (!record.ok)
					throw new Error(JSON.stringify([record.reasons, server.reads]));
				expect(record.value.releaseId).toBe(release);
				expect(record.value.bindings[0]?.freightId).toBe(freight);
				const cold = await stage();
				if (!cold.ok) throw new Error(JSON.stringify(cold.reasons));
				expect(server.reads).toHaveLength(requests[family]);
				expect(state.operations).toBe(server.reads.length);
				expect(server.denied).toEqual([]);
				expect(cold.value.retention).toMatchObject({
					offline: true,
					mode: "mirror",
					digest: original,
					closures: [closure],
				});
				expect(cold.value.retention.digests).toContain(digest);
				if (phase === "cold") {
					expect(spawned).toBe(0);
					expect(requestsSent).toBe(server.reads.length);
					return;
				}
				server.moveTag();
				if (family === "https") {
					state.clock += 60000;
					expect((await cd.sources.poll("shop", runtime.ctx)).ok).toBe(true);
					expect(
						server.reads.filter((url) => url === `GET ${index}`),
					).toHaveLength(2);
				}
				const again = await submit();
				if (family === "github")
					expect(again).toMatchObject({
						ok: false,
						reasons: [{ code: "INTEGRITY_MISMATCH" }],
					});
				else
					expect(again).toMatchObject({
						ok: true,
						value: { releaseId: release, bindings: [{ freightId: freight }] },
					});
				expect(server.denied).toEqual([]);
				const count = state.operations;
				expect(count).toBe(server.reads.length);
				expect(count).toBe(requests[family] + repoll[family]);
				await server.close();
				state.offline = true;
				expect(await stage()).toEqual(cold);
				const project = () =>
					projectReleaseUpgrade({
						store: runtime.store,
						tenant: runtime.ctx.tenant,
						resolve: async (record) => {
							const evidenceDigest = sha256Digest(
								Buffer.from(JSON.stringify(published.fixture.signature)),
							);
							const bundle = await cd.artifacts.get(evidenceDigest);
							if (!bundle || sha256Digest(bundle) !== evidenceDigest) return;
							if (record.freightId !== freight) {
								if (
									family !== "https" ||
									record.manifest?.artifacts[0]?.digest !== digest
								)
									return;
								const archive = await cd.artifacts
									.get(digest)
									.catch(() => undefined);
								if (!archive || sha256Digest(archive) !== digest) return;
							}
							return {
								release: JSON.stringify(published.fixture.release),
								evidenceDigest,
							};
						},
						verifyNormalized: (release, key, manifest) =>
							verifyApplicationContent(release, key, manifest, runtime.ctx, {
								artifacts: cd.artifacts,
								readArchive,
							}),
					});
				const checkpoint = await project();
				if (!checkpoint.ok) throw new Error("Unverified migration");
				expect(checkpoint.value.freight).toHaveLength(
					family === "https" ? 2 : 1,
				);
				expect(
					checkpoint.value.freight.find((item) => item.id === freight),
				).toMatchObject({ status: "bound", releaseId: release });
				for (const item of checkpoint.value.freight)
					expect(item.releaseId).toBe(release);
				const assertBlocked = await verifyRetainedDeployment(
					home,
					fixture,
					checkpoint.value,
				);
				if (phase === "warm") {
					state.authorized = false;
					expect((await stage()).ok).toBe(false);
					await assertBlocked();
					state.authorized = true;
					expect(await stage()).toEqual(cold);
					expect(
						(
							await cd.releases.withdraw(
								id,
								"publisher provenance revoked",
								runtime.ctx,
							)
						).ok,
					).toBe(true);
					expect(await stage()).toMatchObject({ ok: false });
					await assertBlocked();
				} else {
					const hex = digest.slice(7);
					const blob = join(
						home,
						"cd",
						"artifacts",
						"blobs",
						"sha256",
						hex.slice(0, 2),
						hex,
					);
					const originalBytes = await readFile(blob);
					expect(sha256Digest(originalBytes)).toBe(original);
					await writeFile(blob, Buffer.alloc(originalBytes.length));
					expect((await stage()).ok).toBe(false);
					const tampered = await project();
					if (!tampered.ok) throw new Error("Unverified migration");
					expect(tampered.value.freight.map((entry) => entry.id)).toEqual(
						checkpoint.value.freight.map((entry) => entry.id),
					);
					for (const entry of tampered.value.freight)
						expect(entry.status).toBe("legacy-unbound");
					await assertBlocked();
					await writeFile(blob, originalBytes);
					expect(await stage()).toEqual(cold);
					await cd.artifacts.delete(
						digest,
						"retained archive removed",
						runtime.ctx,
					);
					expect((await stage()).ok).toBe(false);
					await assertBlocked();
				}
				expect(state.operations).toBe(count);
				expect(spawned).toBe(0);
				expect(requestsSent).toBe(server.reads.length);
			} finally {
				await runtime.close();
			}
		} finally {
			network.unsubscribe(sent);
			processes.unsubscribe(started);
			await server.close();
			await rm(home, { recursive: true, force: true });
		}
	},
);
