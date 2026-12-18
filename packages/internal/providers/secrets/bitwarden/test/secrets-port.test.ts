import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
	BitwardenError,
	bitwardenBinding,
	createBitwardenSecretsPort,
} from "../src/index.js";
import { createFakeBitwarden } from "./support/fake-bitwarden.js";

const binding = bitwardenBinding({
	organizationId: "11111111-1111-4111-8111-111111111111",
	projectId: "22222222-2222-4222-8222-222222222222",
});

describe("the bitwarden SecretsPort", () => {
	it("creates, reads and updates one secret per key in the bound project", async () => {
		const fake = createFakeBitwarden();
		const port = createBitwardenSecretsPort({ client: fake.client, binding });
		expect(port.kind).toBe("bitwarden");
		await port.put("HOBO_CI_VALKEY_URL", "synthetic-1");
		await port.put("HOBO_CI_VALKEY_URL", "synthetic-2");
		expect(fake.secrets.size).toBe(1);
		const read = await port.access("HOBO_CI_VALKEY_URL");
		expect(read).toMatchObject({ status: "ok", material: "synthetic-2" });
		expect(binding.apiUrl).toBe("https://api.bitwarden.com");
	});

	it("ignores the same key in another project", async () => {
		const fake = createFakeBitwarden();
		fake.seed({
			id: "99999999-9999-4999-8999-999999999999",
			key: "HOBO_CI_VALKEY_URL",
			value: "other-project",
			note: "",
			organizationId: "11111111-1111-4111-8111-111111111111",
			projectId: "99999999-9999-4999-8999-999999999990",
			revisionDate: "2026-11-12T00:00:00.000Z",
		});
		const port = createBitwardenSecretsPort({ client: fake.client, binding });
		expect(await port.access("HOBO_CI_VALKEY_URL")).toMatchObject({
			status: "denied",
			code: "secret-not-found",
		});
	});

	it("never carries the SDK's error text, which may quote a value", async () => {
		const port = createBitwardenSecretsPort({
			binding,
			client: {
				secrets: () => ({
					list: async () => {
						throw new Error("boom synthetic-secret-value");
					},
					get: async () => {
						throw new Error("unused");
					},
					create: async () => {
						throw new Error("unused");
					},
					update: async () => {
						throw new Error("unused");
					},
				}),
			},
		});
		const result = await port.access("HOBO_CI_VALKEY_URL");
		expect(result).toMatchObject({
			status: "denied",
			code: "bitwarden-unavailable",
		});
		expect(inspect(result)).not.toContain("synthetic-secret-value");
	});

	it("refuses a binding that is not one", () => {
		expect(() =>
			bitwardenBinding({
				organizationId: "nope",
				projectId: "22222222-2222-4222-8222-222222222222",
			}),
		).toThrow(BitwardenError);
		expect(() =>
			bitwardenBinding({
				organizationId: "11111111-1111-4111-8111-111111111111",
				projectId: "22222222-2222-4222-8222-222222222222",
				apiUrl: "http://api.bitwarden.com",
			}),
		).toThrow(BitwardenError);
	});

	it("creates a key only once: a second create-only sees the first", async () => {
		const fake = createFakeBitwarden();
		const port = createBitwardenSecretsPort({ client: fake.client, binding });
		const first = await port.createOnly?.("HOBO_CD_CLAIM_1", "first");
		const second = await port.createOnly?.("HOBO_CD_CLAIM_1", "second");
		expect(first).toMatchObject({ created: true });
		expect(second).toEqual({ created: false });
		expect(await port.access("HOBO_CD_CLAIM_1")).toMatchObject({
			material: "first",
		});
	});

	it("lets exactly one of two racing create-only calls win, and keeps one secret", async () => {
		const fake = createFakeBitwarden();
		const one = createBitwardenSecretsPort({ client: fake.client, binding });
		const two = createBitwardenSecretsPort({ client: fake.client, binding });
		const results = await Promise.all([
			one.createOnly?.("HOBO_CD_CLAIM_1", "one"),
			two.createOnly?.("HOBO_CD_CLAIM_1", "two"),
		]);
		expect(results.filter((result) => result?.created)).toHaveLength(1);
		expect(
			[...fake.secrets.values()].filter(
				(secret) => secret.key === "HOBO_CD_CLAIM_1",
			),
		).toHaveLength(1);
		const winner = results[0]?.created ? "one" : "two";
		expect(await one.access("HOBO_CD_CLAIM_1")).toMatchObject({
			material: winner,
		});
	});

	it("reads the earliest created secret when a key repeats in the project", async () => {
		const fake = createFakeBitwarden();
		const seeded = {
			key: "HOBO_CI_VALKEY_URL",
			note: "",
			organizationId: "11111111-1111-4111-8111-111111111111",
			projectId: "22222222-2222-4222-8222-222222222222",
			revisionDate: "2026-11-12T00:00:09.000Z",
		};
		fake.seed({
			...seeded,
			id: "88888888-8888-4888-8888-888888888888",
			value: "later",
			creationDate: "2026-11-12T00:00:05.000Z",
		});
		fake.seed({
			...seeded,
			id: "99999999-9999-4999-8999-999999999999",
			value: "earlier",
			creationDate: "2026-11-12T00:00:01.000Z",
		});
		const port = createBitwardenSecretsPort({ client: fake.client, binding });
		expect(await port.access("HOBO_CI_VALKEY_URL")).toMatchObject({
			material: "earlier",
		});
	});
});
