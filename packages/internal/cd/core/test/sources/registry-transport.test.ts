import { expect, it } from "vitest";
import {
	createRegistryTransport,
	PrivateSourceOrigins,
} from "../../src/sources/index.js";

const url = "https://releases.example.org:5443/team/app.git/git-upload-pack";
const read = {
	method: "GET" as const,
	url,
	headers: {},
	timeoutMs: 3000,
	maxResponseBytes: 3,
};
const write = {
	...read,
	method: "POST" as const,
	body: "\x01\xff",
	headers: { "content-type": "application/x-git-upload-pack-request" },
};
it("pins Git negotiation and ranged reads to approved addresses, refusing a rebound host and any redirect", async () => {
	const addresses = ["93.184.216.34"];
	let calls = 0;
	const { http, readTarball } = createRegistryTransport({
		authorize: async (endpoint) => endpoint.href === url,
		encoding: "latin1",
		transport: {
			async resolve() {
				return addresses;
			},
			async uploadPack(input) {
				calls++;
				expect(input.url).toBe(url);
				expect(input.address).toBe(addresses[0]);
				expect([...input.body]).toEqual([1, 255]);
				return new Response(Uint8Array.of(0, 128, 255));
			},
			async get() {
				calls++;
				if (calls === 2)
					return new Response(Uint8Array.of(252), { status: 206 });
				if (calls === 3) return new Response(Uint8Array.of(1, 2, 3, 4));
				return Response.redirect("https://outside.example.org/");
			},
		},
	});
	expect((await http(write)).body).toBe("\0\x80\xff");
	expect(await http(read)).toMatchObject({ status: 206, body: "\xfc" });
	await expect(http(read)).rejects.toThrow("refused");
	await expect(readTarball(read, new AbortController().signal)).rejects.toThrow(
		"refused",
	);
	await expect(
		http({ ...read, url: "https://other.example.org/" }),
	).rejects.toThrow("refused");
	addresses.push("169.254.169.254");
	await expect(http(write)).rejects.toThrow("refused");
	await expect(http(read)).rejects.toThrow("refused");
	expect(calls).toBe(4);
});

const origin = new URL(url).origin;
const address = "10.4.2.37";
const local = { origin, addresses: [address] };

it("restricts private enrollment to unique DNS origins and bounded private addresses", () => {
	for (const origin of [
		"http://registry.internal",
		"https://10.0.0.1",
		"https://[fd3e::1]",
		"https://foo.localhost",
		"https://registry",
		"https://metadata.google.internal",
		"https://instance-data.ec2.internal",
		"https://token@registry.internal",
		"https://*.internal",
		"https://registry.internal.",
		"https://registry.internal:0",
		"https://registry.internal/path",
	])
		expect(() => new PrivateSourceOrigins([{ ...local, origin }])).toThrow(
			"Invalid private source enrollment",
		);
	for (const ip of [
		"10.0.0.0/8",
		"93.184.216.34",
		"0.0.0.0",
		"127.0.0.1",
		"100.100.100.200",
		"169.254.169.254",
		"172.32.0.1",
		"192.0.2.1",
		"fe80::1",
		"fd3e::1%zone",
		"fd00:0ec2:0:0::254",
		"::",
		"::1",
		"::ffff:10.4.2.37",
	])
		expect(
			() => new PrivateSourceOrigins([{ origin, addresses: [ip] }]),
		).toThrow("Invalid private source enrollment");
	for (const entries of [
		[],
		[local, local],
		[{ origin, addresses: [] }],
		[{ origin, addresses: ["fd12::1", "fd12:0::1"] }],
	])
		expect(() => new PrivateSourceOrigins(entries)).toThrow(
			"Invalid private source enrollment",
		);
});

it("pins each private read to its own origin, checks revocation after DNS and refuses public fallback", async () => {
	const other = "https://token.example.org";
	const pins = [address, "fd12::1"];
	const privateOrigins = new PrivateSourceOrigins([
		{ origin, addresses: pins },
		{ origin: other, addresses: ["172.16.0.1"] },
	]);
	pins.push("192.168.90.1");
	let answers = [address, "fd12:0::1"];
	let active = true;
	let revoked = false;
	const calls: string[] = [];
	const { http, readTarball } = createRegistryTransport({
		encoding: "latin1",
		privateOrigins,
		authorize: async () => active,
		transport: {
			async resolve() {
				if (revoked) active = false;
				return answers;
			},
			async get({ address, headers }) {
				calls.push(address);
				if (headers.range) return new Response(null, { status: 206 });
				return Response.redirect(url);
			},
			async uploadPack({ address }) {
				calls.push(address);
				return new Response("ok");
			},
		},
	});
	expect((await http(write)).body).toBe("ok");
	answers = ["fd12:0::1"];
	expect(
		(
			await readTarball(
				{ ...read, headers: { range: "bytes=0-2" } },
				new AbortController().signal,
			)
		).status,
	).toBe(206);
	await expect(http(read)).rejects.toThrow("refused");
	answers = [address];
	for (const target of [
		url.replace(":5443", ""),
		other,
		"https://unknown.internal",
	]) {
		await expect(http({ ...read, url: target })).rejects.toThrow("refused");
	}
	for (const ips of [
		[],
		["172.16.0.1"],
		["192.168.90.1"],
		["::ffff:10.4.2.37"],
		["93.184.216.34"],
		[address, "93.184.216.34"],
		[address, "169.254.169.254"],
		[address, "10.4.2.38"],
	]) {
		answers = ips;
		await expect(http(write)).rejects.toThrow("refused");
	}
	answers = [address];
	revoked = true;
	await expect(http(write)).rejects.toThrow("refused");
	expect(calls).toEqual([address, "fd12:0::1", "fd12:0::1"]);
});
