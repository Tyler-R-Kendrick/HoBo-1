import { expect, it, vi } from "vitest";
import { nodeCaStore, snapshotDefaultTrust } from "../../src/tls-trust.js";

it("uses the effective roots when the runtime exposes them", () => {
	const read = vi.fn((source: "default" | "bundled" | "extra") => {
		if (source === "default") return ["fixture-bundled", "fixture-extra"];
		return source === "bundled" ? ["fixture-bundled"] : ["fixture-extra"];
	});
	expect(snapshotDefaultTrust(read, "22.23.4", "bundled")).toEqual([
		"fixture-bundled",
		"fixture-extra",
	]);
	expect(read).toHaveBeenCalledTimes(3);
});

it("accepts duplicate roots when all occurrences are accounted for", () => {
	const read = (source: "default" | "bundled" | "extra") =>
		source === "default" ? ["fixture-root", "fixture-root"] : ["fixture-root"];
	expect(snapshotDefaultTrust(read, "22.23.4", "bundled")).toEqual([
		"fixture-root",
		"fixture-root",
	]);
});

it("refuses when the runtime cannot inspect its effective trust", () => {
	expect(() => snapshotDefaultTrust(undefined)).toThrow(
		"This Node runtime cannot inspect its effective TLS trust.",
	);
});

it.each([
	["22.14.0", false],
	["22.15.0", true],
	["23.9.0", false],
	["23.10.0", true],
	["24.0.0", true],
	["24.22.2", true],
	["24.0.0-rc.1", false],
	["25.0.0", false],
	["invalid", false],
] as const)(
	"checks the reviewed Node runtime range (%s)",
	(version, supported) => {
		const read = (source: "default" | "bundled" | "extra") =>
			source === "extra" ? [] : ["fixture-root"];
		if (supported)
			expect(snapshotDefaultTrust(read, version, "bundled")).toEqual([
				"fixture-root",
			]);
		else
			expect(() => snapshotDefaultTrust(read, version, "bundled")).toThrow(
				"This Node runtime has not been verified for effective TLS trust.",
			);
	},
);

it.each([
	{
		effective: ["fixture-bundled"],
		bundled: ["fixture-bundled"],
		extra: ["fixture-missing-extra"],
	},
	{
		effective: ["fixture-bundled"],
		bundled: ["fixture-missing-bundled"],
		extra: [],
	},
	{ effective: ["fixture-bundled"], bundled: [], extra: [] },
	{
		effective: ["fixture-root"],
		bundled: ["fixture-root"],
		extra: ["fixture-root"],
	},
])(
	"refuses a trust snapshot that cannot be verified",
	({ effective, bundled, extra }) => {
		const read = (source: "default" | "bundled" | "extra") => {
			if (source === "default") return effective;
			return source === "bundled" ? bundled : extra;
		};
		expect(() => snapshotDefaultTrust(read, "22.23.4", "bundled")).toThrow(
			"This Node runtime cannot verify its effective TLS trust.",
		);
	},
);

it("under --use-openssl-ca, takes OpenSSL's roots plus the extra ones as the effective trust", () => {
	const read = vi.fn((source: "default" | "bundled" | "extra") => {
		if (source === "default") return ["fixture-openssl", "fixture-extra"];
		return source === "bundled" ? ["fixture-bundled"] : ["fixture-extra"];
	});
	expect(snapshotDefaultTrust(read, "22.23.4", "openssl")).toEqual([
		"fixture-openssl",
		"fixture-extra",
	]);
	expect(read).not.toHaveBeenCalledWith("bundled");
});

it.each([
	{ effective: [], extra: [] },
	{ effective: ["fixture-openssl"], extra: ["fixture-missing-extra"] },
])(
	"under --use-openssl-ca, still refuses an empty or incomplete trust",
	({ effective, extra }) => {
		const read = (source: "default" | "bundled" | "extra") =>
			source === "default" ? effective : source === "extra" ? extra : [];
		expect(() => snapshotDefaultTrust(read, "22.23.4", "openssl")).toThrow(
			"This Node runtime cannot verify its effective TLS trust.",
		);
	},
);

it.each([
	[[], "", "bundled"],
	[[], "--use-openssl-ca --max-old-space-size=8192", "openssl"],
	[["--use-openssl-ca"], "", "openssl"],
	[["--use-bundled-ca"], "--use-openssl-ca", "bundled"],
	[["--use-openssl-ca", "--use-bundled-ca"], "", "bundled"],
] as const)(
	"reads the CA store Node was started with (%j, %s)",
	(execArgv, options, store) => {
		expect(nodeCaStore(execArgv, options)).toBe(store);
	},
);
