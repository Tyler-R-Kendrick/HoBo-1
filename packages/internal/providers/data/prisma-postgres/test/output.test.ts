import { parseJsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";
import { PrismaProviderError } from "../src/errors.js";
import { parseCreateDbJson } from "../src/output.js";
import { fixture } from "./harness.js";

describe("parseCreateDbJson", () => {
	it("parses the pinned CLI's success document", () => {
		const result = parseCreateDbJson(fixture("create.success.json"));
		expect(result.projectId).toBe("proj_fake000000000000");
		expect(result.region).toBe("us-east-1");
		expect(result.outputMode).toBe("json");
		expect(result.deletionDateIso).toBe("2026-08-09T13:00:00.000Z");
	});

	it("labels the expiry as CLI-local, because the CLI computes it from its own clock", () => {
		const result = parseCreateDbJson(fixture("create.success.json"));
		expect(result.expirySource).toBe("cli-local-clock");
	});

	it("maps a rate-limit document to PROVIDER_RATE_LIMITED with the retry hint", () => {
		try {
			parseCreateDbJson(fixture("create.rate-limited.json"));
			expect.unreachable("a rate-limit document must throw");
		} catch (error) {
			if (!(error instanceof PrismaProviderError)) throw error;
			expect(error.code).toBe("PROVIDER_RATE_LIMITED");
			expect(error.retryable).toBe(true);
			expect(error.retryAfterMs).toBe(60_000);
		}
	});

	it("maps an upstream 5xx to PROVIDER_OPERATION_AMBIGUOUS", () => {
		try {
			parseCreateDbJson(fixture("create.api-error-500.json"));
			expect.unreachable("an upstream 5xx must throw");
		} catch (error) {
			if (!(error instanceof PrismaProviderError)) throw error;
			expect(error.code).toBe("PROVIDER_OPERATION_AMBIGUOUS");
		}
	});

	it("fails closed on malformed JSON without echoing the credential", () => {
		try {
			parseCreateDbJson(fixture("create.malformed.txt"));
			expect.unreachable("malformed JSON must throw");
		} catch (error) {
			if (!(error instanceof PrismaProviderError)) throw error;
			expect(error.code).toBe("PROVIDER_CONTRACT_CHANGED");
			expect(JSON.stringify(error.toJSON())).not.toContain("postgresql://");
		}
	});

	it("fails closed when the CLI renames its fields", () => {
		expect(() =>
			parseCreateDbJson(fixture("create.renamed-fields.json")),
		).toThrowError(/missing the string field `claimUrl`/u);
	});

	it("rejects a project id that is not a proj_ identifier", () => {
		const body = Object.fromEntries([
			...Object.entries(parseJsonObject(fixture("create.success.json"))),
			["projectId", "../../admin"],
		]);
		expect(() => parseCreateDbJson(JSON.stringify(body))).toThrowError(
			/`proj_…` identifier/u,
		);
	});

	it("rejects trailing output after the JSON document", () => {
		expect(() =>
			parseCreateDbJson(
				`${fixture("create.success.json")}\nAnalytics flushed.`,
			),
		).toThrowError(/single JSON document/u);
	});
});
