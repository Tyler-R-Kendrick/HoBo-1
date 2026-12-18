import { describe, expect, it } from "vitest";

function samplePem(label: string, body: string) {
	return [`-----BEGIN ${label}-----`, body, `-----END ${label}-----`].join(
		"\n",
	);
}
export function describeRedaction<Profile>(
	name: string,
	redact: (text: string, limit?: number) => string,
	profile: Profile,
	expected: Profile,
) {
	describe(name, () => {
		it("still redacts every long token-shaped run", () => {
			expect(redact(`denied for ${"A1b2".repeat(8)} here`)).toBe(
				"denied for [redacted] here",
			);
		});

		it("now also redacts short secrets and flattens control characters", () => {
			for (const secret of [
				"password=hunter2",
				"Bearer abc123",
				"https://user:pw@host/x",
				samplePem("PRIVATE KEY", "MIIB"),
			])
				expect(redact(`denied ${secret} here`)).toBe("denied [redacted] here");
			expect(redact("line one\n\u001b[31mforged")).toBe("line one  [31mforged");
		});

		it("keeps its limit of 400 characters", () => {
			expect(redact("ab ".repeat(300))).toHaveLength(401);
		});
	});

	describe("the shared shapes, through this caller", () => {
		const header = `eyJ${"h".repeat(53)}`;
		const payload = "eyJzdWIiOiJhZG1pbiIsInJvbGUiOiJyb290In0";
		const signature = "s".repeat(48);
		it.each([
			["a JWT", `${header}.${payload}.${signature}`],
			["a private key", samplePem("RSA PRIVATE KEY", "MIIEpAIBAAKCAQEA")],
			["a URL with credentials", "https://admin:hunter2@db.example.com/app"],
		])("redacts %s whole", (_case, secret) => {
			const text = `before ${secret} after`;
			expect(redact(text)).toBe("before [redacted] after");
		});
	});

	describe("the long-token profile, through this caller", () => {
		const LONG = 1_000_000;
		it("is the shared one", () => {
			expect(profile).toBe(expected);
		});
		it.each([
			["Bearer abcd\u0007SECRCTL3 ok", "SECRCTL3"],
			["token=abcd\u0000SECRCTL2tail", "SECRCTL2"],
		])(
			"reads a credential on through a control character: %j",
			(text, marker) => {
				expect(redact(text, LONG)).not.toContain(marker);
			},
		);
	});
}
