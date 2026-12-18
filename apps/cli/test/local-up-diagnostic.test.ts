import { describe, expect, it } from "vitest";
import { localUpDiagnostic } from "./support/local-up-diagnostic.js";

describe("local up test failure diagnostics", () => {
	it("classifies a failed control request without exposing child output", () => {
		const secret = "PRIVATE_TOKEN_and_/sensitive/path";
		const output = localUpDiagnostic(
			Object.assign(new Error(secret), {
				code: 1,
				signal: null,
				stdout: JSON.stringify({
					code: "HOBO_UP_FAILED",
					message: `Local deployment control failed ${secret}`,
				}),
				stderr: secret,
				message: secret,
			}),
		);
		expect(output).toBe(
			"anonymous local up failed (exit=1, signal=none-or-unknown, category=control-request-failed)",
		);
		expect(output).not.toContain(secret);
	});

	it("handles malformed and untrusted values without echoing them", () => {
		const secret = "PRIVATE_TOKEN_and_/sensitive/path";
		for (const input of [
			{ code: secret, signal: secret, stdout: secret, stderr: secret },
			{
				code: 9999999,
				signal: secret,
				stdout: JSON.stringify({ code: secret, message: secret }),
			},
			{ code: -1, signal: secret, stdout: secret.repeat(100_000) },
		]) {
			const output = localUpDiagnostic(input);
			expect(output).toBe(
				"anonymous local up failed (exit=unknown, signal=none-or-unknown, category=unclassified)",
			);
			expect(output).not.toContain(secret);
		}
	});

	it("reports only known signal and code categories", () => {
		expect(
			localUpDiagnostic({
				signal: "SIGKILL",
				stdout: JSON.stringify({ code: "HOBO_UP_INPUTS_CHANGED" }),
			}),
		).toBe(
			"anonymous local up failed (exit=unknown, signal=SIGKILL, category=inputs-changed)",
		);
		expect(localUpDiagnostic(null)).toBe(
			"anonymous local up failed (no child details)",
		);
	});
});
