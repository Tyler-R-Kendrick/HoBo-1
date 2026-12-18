import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	guardLoopbackProxyRequests,
	guardLoopbackRequests,
	isSameOriginRedirect,
	type LoopbackResponse,
	loopbackRequestRefusal,
} from "../src/loopback.js";

type Labeled = { readonly text: string; readonly allowed: boolean };
type OriginCase = {
	readonly value: string | undefined;
	readonly allowed: boolean;
};
type Written = { status?: number; body?: string };

const PORT = 41_873;
const octet = fc.integer({ min: 0, max: 255 });

const randomCase = (word: string) =>
	fc
		.array(fc.boolean(), { minLength: word.length, maxLength: word.length })
		.map((upper) =>
			[...word]
				.map((letter, index) => (upper[index] ? letter.toUpperCase() : letter))
				.join(""),
		);

const allowedName = fc.oneof(
	fc.tuple(octet, octet, octet).map(([b, c, d]) => `127.${b}.${c}.${d}`),
	fc.constant("[::1]"),
	randomCase("localhost"),
);

const refusedName = fc.oneof(
	fc
		.tuple(
			fc.integer({ min: 0, max: 255 }).filter((a) => a !== 127),
			octet,
		)
		.map(([a, b]) => `${a}.0.0.${b}`),
	octet.map((d) => `127.0.0.0${d}`),
	fc.constantFrom("127.1", "0x7f.0.0.1", "2130706433", "127.0.0.256"),
	fc.constantFrom("::1", "[0:0:0:0:0:0:0:1]", "[::ffff:127.0.0.1]", "[::]"),
	randomCase("localhost").map((name) => `${name}.`),
	fc.constantFrom("0.0.0.0", "localhost.localdomain", "sub.localhost"),
	allowedName.map((name) => `user@${name}`),
	allowedName.map((name) => `user:pass@${name}`),
	fc.constantFrom("xn--localhost-9za", "xn--80ak6aa92e.com", "xn--l-0fa"),
	fc.constantFrom(
		"localtest.me",
		"127.0.0.1.nip.io",
		"rebind.example",
		"7f000001.1time.rebind.network",
		"localhost.example.com",
	),
);

const name: fc.Arbitrary<Labeled> = fc.oneof(
	allowedName.map((text) => ({ text, allowed: true })),
	refusedName.map((text) => ({ text, allowed: false })),
);

const port: fc.Arbitrary<Labeled> = fc.oneof(
	fc.constant({ text: `:${PORT}`, allowed: true }),
	fc
		.integer({ min: 1, max: 65_535 })
		.filter((other) => other !== PORT)
		.map((other) => ({ text: `:${other}`, allowed: false })),
	fc.constantFrom(
		{ text: "", allowed: false },
		{ text: ":", allowed: false },
		{ text: `:0${PORT}`, allowed: false },
		{ text: `:${PORT}/`, allowed: false },
		{ text: `:+${PORT}`, allowed: false },
	),
);

type OriginChoice =
	| "absent"
	| "same"
	| "same-upper"
	| "https"
	| "null"
	| "trailing-slash"
	| "foreign"
	| "other-loopback";

const originChoice = fc.constantFrom<OriginChoice>(
	"absent",
	"same",
	"same-upper",
	"https",
	"null",
	"trailing-slash",
	"foreign",
	"other-loopback",
);

function originFor(choice: OriginChoice, host: string): OriginCase {
	switch (choice) {
		case "absent":
			return { value: undefined, allowed: true };
		case "same":
			return { value: `http://${host}`, allowed: true };
		case "same-upper":
			return { value: `HTTP://${host.toUpperCase()}`, allowed: true };
		case "https":
			return { value: `https://${host}`, allowed: false };
		case "null":
			return { value: "null", allowed: false };
		case "trailing-slash":
			return { value: `http://${host}/`, allowed: false };
		case "foreign":
			return { value: "https://attacker.example", allowed: false };
		case "other-loopback":
			return {
				value: host.toLowerCase().startsWith("localhost")
					? `http://127.0.0.1:${PORT}`
					: `http://localhost:${PORT}`,
				allowed: false,
			};
	}
}

describe("loopbackRequestRefusal", () => {
	it("accepts exactly a loopback Host on the own port with an absent or matching Origin", () => {
		fc.assert(
			fc.property(
				name,
				port,
				fc.boolean(),
				originChoice,
				(hostName, hostPort, hostAbsent, choice) => {
					const host = hostAbsent ? undefined : hostName.text + hostPort.text;
					const hostAllowed =
						!hostAbsent && hostName.allowed && hostPort.allowed;
					const origin = originFor(choice, host ?? "");
					const refusal = loopbackRequestRefusal(host, origin.value, PORT);
					if (!hostAllowed) expect(refusal).toBe("host");
					else expect(refusal).toBe(origin.allowed ? undefined : "origin");
				},
			),
			{ seed: 1206, numRuns: 2_000 },
		);
	});

	it("refuses every Host when the server port is unknown", () => {
		expect(
			loopbackRequestRefusal(`127.0.0.1:${PORT}`, undefined, undefined),
		).toBe("host");
	});

	it("accepts the named public origin only with its own Origin", () => {
		const tunnel = "https://quick.trycloudflare.com";
		expect(
			loopbackRequestRefusal(
				"quick.trycloudflare.com",
				undefined,
				PORT,
				tunnel,
			),
		).toBeUndefined();
		expect(
			loopbackRequestRefusal("quick.trycloudflare.com", tunnel, PORT, tunnel),
		).toBeUndefined();
		expect(
			loopbackRequestRefusal(
				"quick.trycloudflare.com",
				"https://attacker.example",
				PORT,
				tunnel,
			),
		).toBe("origin");
		expect(
			loopbackRequestRefusal(
				"other.trycloudflare.com",
				undefined,
				PORT,
				tunnel,
			),
		).toBe("host");
		expect(
			loopbackRequestRefusal(
				"quick.trycloudflare.com",
				undefined,
				PORT,
				`${tunnel}/path`,
			),
		).toBe("host");
	});
});

describe("isSameOriginRedirect", () => {
	const own = `http://127.0.0.1:${PORT}`;

	it("accepts paths and absolute URLs on the own origin", () => {
		for (const target of ["/", "/s/token/", "next?x=1", `${own}/done`])
			expect(isSameOriginRedirect(target, own)).toBe(true);
	});

	it("refuses targets that leave the own origin", () => {
		for (const target of [
			"//attacker.example/",
			"/\\attacker.example/",
			"\\\\attacker.example",
			"https://attacker.example/",
			`http://localhost:${PORT}/`,
			`http://127.0.0.1:${PORT + 1}/`,
			"javascript:alert(1)",
			"\t//attacker.example",
		])
			expect(isSameOriginRedirect(target, own)).toBe(false);
	});

	it("refuses an own origin that is not a serialized origin", () => {
		expect(isSameOriginRedirect("/", `${own}/`)).toBe(false);
	});
});

describe("guardLoopbackRequests", () => {
	function recorder() {
		const written: Written = {};
		const response: LoopbackResponse = {
			writeHead(status) {
				written.status = status;
				return response;
			},
			end(body) {
				written.body = body;
				return response;
			},
		};
		return { written, response };
	}

	it("answers 421 to a foreign Host and 403 to a foreign Origin without calling the handler", () => {
		let calls = 0;
		const handler = guardLoopbackRequests(() => {
			calls++;
		});
		const host = recorder();
		handler(
			{
				headers: { host: `rebind.example:${PORT}` },
				socket: { localPort: PORT },
			},
			host.response,
		);
		const origin = recorder();
		handler(
			{
				headers: {
					host: `127.0.0.1:${PORT}`,
					origin: "https://attacker.example",
				},
				socket: { localPort: PORT },
			},
			origin.response,
		);
		expect([host.written.status, origin.written.status, calls]).toEqual([
			421, 403, 0,
		]);
	});

	it("passes a same-origin loopback request to the handler", () => {
		let calls = 0;
		const handler = guardLoopbackRequests(
			() => {
				calls++;
			},
			() => undefined,
		);
		handler(
			{
				headers: {
					host: `localhost:${PORT}`,
					origin: `http://localhost:${PORT}`,
				},
				socket: { localPort: PORT },
			},
			recorder().response,
		);
		expect(calls).toBe(1);
	});
});

describe("guardLoopbackProxyRequests", () => {
	function respond() {
		const written: Written = {};
		const response: LoopbackResponse = {
			writeHead(status) {
				written.status = status;
				return response;
			},
			end(body) {
				written.body = body;
				return response;
			},
		};
		return { written, response };
	}

	it("forwards only absolute-form http and https request targets", () => {
		const forwarded: string[] = [];
		const handler = guardLoopbackProxyRequests((request) => {
			forwarded.push(request.url ?? "");
		});
		const targets = [
			["http://example.com/path", true],
			["HTTPS://example.com:8443/", true],
			["/", false],
			["/callback?code=c", false],
			["//attacker.example/", false],
			["*", false],
			["example.com:443", false],
			["ftp://example.com/", false],
			["javascript:alert(1)", false],
			[" http://example.com/", false],
			["", false],
		] as const;
		for (const [url, allowed] of targets) {
			const { written, response } = respond();
			handler(
				{
					url,
					headers: { host: `rebind.example:${PORT}` },
					socket: { localPort: PORT },
				},
				response,
			);
			expect([url, written.status]).toEqual([url, allowed ? undefined : 400]);
		}
		expect(forwarded).toEqual(
			targets.filter(([, allowed]) => allowed).map(([url]) => url),
		);
	});
});
