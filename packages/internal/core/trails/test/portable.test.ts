import { generateKeySync } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInMemoryKms, JwtSvidIssuer } from "@hobo/identity-core";
import { expect, it } from "vitest";
import { fingerprint } from "../src/recovery/files.js";
import {
	exportApplication,
	recoverApplication,
} from "../src/recovery/portable.js";
import { receiptStore } from "./support/receipt-store.js";

it("reopens a signed export on a clean host without controller credentials", async ({
	onTestFinished,
}) => {
	const parent = mkdtempSync(join(tmpdir(), "isolated-"));
	const original = receiptStore();
	onTestFinished(() => {
		original.db.close();
		rmSync(original.home, { recursive: true, force: true });
		rmSync(parent, { recursive: true, force: true });
	});
	const web = Buffer.from("<h1>Receipts</h1>"),
		worker = Buffer.from("SELECT count(*) AS count FROM receipt");
	const profile = {
		version: "1.2.3",
		missingFeatures: [],
		bindings: ["mail"],
		artifacts: { web: fingerprint(web), worker: fingerprint(worker) },
		backupDigest: original.input.snapshotDigest,
	};
	const kms = createInMemoryKms();
	kms.generateRsaKey("portable");
	const issuer = new JwtSvidIssuer({
		issuerUrl: "https://publisher.test",
		kms,
		activeKeyId: "portable",
		jwksKeyIds: ["portable"],
	});
	const key = generateKeySync("aes", { length: 256 });
	const canary = "private-email@customer.test";
	const contents = { web, worker, files: original.capture() };
	const options = {
		issuer,
		key,
		nowSeconds: 200,
		expiresSeconds: 500,
		scan: async (data: Uint8Array) => !Buffer.from(data).includes(canary),
	};
	const bundle = await exportApplication(profile, contents, options);
	const privateArtifact = Buffer.from(canary);
	await expect(
		exportApplication(
			{
				...profile,
				artifacts: { ...profile.artifacts, web: fingerprint(privateArtifact) },
			},
			{ ...contents, web: privateArtifact },
			options,
		),
	).rejects.toThrow("identifiers");
	const trust = {
		issuer: issuer.issuerUrl,
		jwks: issuer.jwks(),
		nowSeconds: 300,
	};
	const destination = {
		parent,
		key,
		reauthorize: async (name: string) => name === "mail",
		probe: async (root: string) => {
			const server = createServer((_, res) =>
				res.end(readFileSync(join(root, "app/web"))),
			);
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const address = server.address();
			const db = new DatabaseSync(join(root, "data/receipt.db"), {
				readOnly: true,
			});
			try {
				if (!(address instanceof Object))
					throw new Error("Missing test endpoint");
				const response = await fetch(`http://127.0.0.1:${address.port}`);
				const job = readFileSync(join(root, "app/worker"), "utf8");
				return {
					http: response.ok && (await response.text()) === web.toString(),
					worker: db.prepare(job).get()?.count === 1,
					records: await original.verify(join(root, "data")),
				};
			} finally {
				db.close();
				server.close();
			}
		},
	};
	await expect(
		recoverApplication(profile, bundle, trust, {
			...destination,
			key: undefined,
		}),
	).rejects.toThrow("Reauthorize");
	await expect(
		recoverApplication(profile, bundle, trust, {
			...destination,
			reauthorize: async () => false,
		}),
	).rejects.toThrow("binding");
	await expect(
		recoverApplication(
			{ ...profile, missingFeatures: ["gpu"] },
			bundle,
			trust,
			destination,
		),
	).rejects.toThrow("unsupported");
	const restored = await recoverApplication(
		profile,
		bundle,
		trust,
		destination,
	);
	console.log(
		JSON.stringify({ version: restored.version, elapsed: restored.elapsedMs }),
	);
	expect(restored.version).toBe("1.2.3");
	expect(restored.elapsedMs).toBeGreaterThanOrEqual(0);
	expect(restored.manifest).toContain("Reauthorize");
	bundle.encrypted[0] ^= 1;
	await expect(
		recoverApplication(profile, bundle, trust, destination),
	).rejects.toThrow("signature");
	original.insert(2);
	expect(
		original.db.prepare("SELECT COUNT(*) AS count FROM receipt").get()?.count,
	).toBe(2);
});
