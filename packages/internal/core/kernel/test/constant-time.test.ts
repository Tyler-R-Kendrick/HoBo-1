import { describe, expect, it } from "vitest";
import { constantTimeEqual } from "../src/constant-time.js";

describe("constantTimeEqual", () => {
	it("accepts equal secrets as strings or bytes", () => {
		expect(constantTimeEqual("s3cr3t", "s3cr3t")).toBe(true);
		expect(constantTimeEqual(Buffer.from("s3cr3t"), "s3cr3t")).toBe(true);
	});

	it("rejects secrets that differ in content or length without throwing", () => {
		expect(constantTimeEqual("s3cr3t", "s3cr3T")).toBe(false);
		expect(constantTimeEqual("s3cr3t", "s3cr3t-longer")).toBe(false);
		expect(constantTimeEqual("", new Uint8Array(32))).toBe(false);
	});

	it("treats a missing secret as equal only to another missing secret", () => {
		expect(constantTimeEqual(undefined, undefined)).toBe(true);
		expect(constantTimeEqual(undefined, "")).toBe(false);
		expect(constantTimeEqual("", undefined)).toBe(false);
	});
});
