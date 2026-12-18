import { describe, expect, it } from "vitest";

import {
	type CapabilityBindingInput,
	parseCapabilityBinding,
	parseSecretRef,
} from "../src/index.js";

const base: CapabilityBindingInput = {
	schemaVersion: "hobo.capability-binding/v1",
	id: "binding-01",
	resourceRef: "resource://yard/neon/db",
	capabilityProfileRef: "data.postgres/v1",
	bindingProfileRef: "binding.postgresql/v1",
	type: "postgresql",
	provider: "neon",
	endpoints: [
		{
			protocol: "postgresql",
			addressRef: {
				host: "ep-cool.us-east-2.aws.neon.tech",
				port: 5432,
				tls: true,
			},
			role: "primary",
		},
	],
	credentialRef: "hobo-secret://tenant/neon/db#connection",
	renewable: true,
	rotationSupported: true,
	revocationSupported: true,
	producerEvidenceRef: "evidence://neon/claimable-postgres/v1",
};

describe("capability binding", () => {
	it("parses a postgres binding with a referenced credential", () => {
		const binding = parseCapabilityBinding(base, parseSecretRef);
		expect(binding.credentialRef).toBe(
			"hobo-secret://tenant/neon/db#connection",
		);
		expect(binding.endpoints[0]?.addressRef.tls).toBe(true);
	});

	it("accepts provider-defined protocol identifiers", () => {
		const endpoint = {
			protocol: "example+mesh.v2",
			addressRef: { host: "db.example.test", tls: true },
		};
		const result = parseCapabilityBinding(
			{ ...base, endpoints: [endpoint] },
			parseSecretRef,
		);
		expect(result.endpoints[0]?.protocol).toBe(endpoint.protocol);
	});

	it.each(["null", "123", '["https"]', '{"toString":null,"valueOf":null}'])(
		"refuses a non-string protocol from a wire binding (%s)",
		(wireProtocol) => {
			const endpoint = {
				protocol: JSON.parse(wireProtocol),
				addressRef: { host: "db.example.test", tls: true },
			};
			expect(() =>
				parseCapabilityBinding(
					{ ...base, endpoints: [endpoint] },
					parseSecretRef,
				),
			).toThrow(/protocol identifier/u);
		},
	);

	it("keeps credential material out of the serialized binding", () => {
		const binding = parseCapabilityBinding(base, parseSecretRef);
		const serialized = JSON.stringify(binding);
		expect(serialized).not.toMatch(/postgresql:\/\//u);
		expect(serialized).not.toContain("password");
	});

	it("rejects a connection string smuggled into the endpoint host", () => {
		expect(() =>
			parseCapabilityBinding(
				{
					...base,
					endpoints: [
						{
							protocol: "postgresql",
							addressRef: { host: "user:pw@db.example.com", tls: true },
						},
					],
				},
				parseSecretRef,
			),
		).toThrow(/bare hostname/u);
	});

	it("rejects a plaintext credential in credentialRef", () => {
		// `parseCapabilityBinding` refuses for a dozen unrelated reasons (bad
		// schemaVersion, missing profile ref, out-of-range port). A bare
		// `.toThrow()` here would have gone green on any of them, so it did not
		// establish that the *secret-locator* rule is what rejects a
		// connection string — the one property this test is named for.
		let thrown: unknown;
		try {
			parseCapabilityBinding(
				{ ...base, credentialRef: "postgresql://user:pw@host:5432/db" },
				parseSecretRef,
			);
		} catch (cause) {
			thrown = cause;
		}
		expect(thrown, "plaintext credential was admitted").toBeInstanceOf(Error);
		// SAFETY: the preceding assertion proves the caught value is an Error.
		const error = thrown as Error & { code?: unknown };
		expect(error.name).toBe("SecretRefError");
		expect(error.code).toBe("SECRET_REFERENCE_EMBEDS_VALUE");
		expect(error.message).toBe(
			"value looks like a plaintext credential, not a secret locator; deposit it into secret custody and reference it instead",
		);
	});

	it("rejects a binding with no endpoints", () => {
		expect(() =>
			parseCapabilityBinding({ ...base, endpoints: [] }, parseSecretRef),
		).toThrow(/no endpoints/u);
	});

	it("rejects an out-of-range port", () => {
		expect(() =>
			parseCapabilityBinding(
				{
					...base,
					endpoints: [
						{
							protocol: "postgresql",
							addressRef: { host: "db.example.com", port: 0, tls: true },
						},
					],
				},
				parseSecretRef,
			),
		).toThrow(/port is out of range/u);
	});

	it("canonically orders endpoints so equivalent bindings compare equal", () => {
		const pooled = {
			protocol: "postgresql" as const,
			addressRef: { host: "ep-cool-pooler.neon.tech", port: 5432, tls: true },
			role: "pooled",
		};
		// SAFETY: base declares one primary endpoint and the test does not mutate it.
		const primary = base.endpoints[0] as (typeof base.endpoints)[number];
		const a = parseCapabilityBinding(
			{ ...base, endpoints: [primary, pooled] },
			parseSecretRef,
		);
		const b = parseCapabilityBinding(
			{ ...base, endpoints: [pooled, primary] },
			parseSecretRef,
		);
		expect(JSON.stringify(a)).toBe(JSON.stringify(b));
	});
});
