import assert from "node:assert/strict";
import { Script } from "node:vm";
import { ownerDeviceView } from "../../../../apps/cli/src/owner-device-view.js";

const source = ownerDeviceView("fixture", Number.MAX_SAFE_INTEGER)
	.split('<script nonce="fixture">')[1]
	?.split("</script>")[0];
assert(source);
const script = new Script(
	source +
		'\nseq = startingSequence; pub = "peer"; send({}).then(() => "ok", error => error.message);',
);
const responses = [200, 403, 410, 503, 0] as const;
const offline = (status: number) => status === 503 || status === 0;
let traces = 0;

async function check(
	startingSequence: number,
	statuses: number[],
	expected: string[],
) {
	const actual: string[] = [];
	let encrypted = 0;
	const element = { querySelector: () => ({}) };
	const outcome = await script.runInNewContext({
		startingSequence,
		TextEncoder,
		TextDecoder,
		btoa,
		atob,
		AbortSignal,
		isSecureContext: true,
		location: { pathname: "/fixture" },
		document: { querySelector: () => element, getElementById: () => element },
		sessionStorage: { getItem: () => null },
		setTimeout: (fn: () => void, millis: number) => {
			if (millis < 1000) fn();
		},
		crypto: {
			subtle: {
				encrypt: () => Uint8Array.of(++encrypted),
				decrypt: () => new TextEncoder().encode("{}"),
			},
		},
		fetch: async (_path: string, { body }: { body: string }) => {
			const status = statuses[actual.length];
			actual.push(body);
			if (!status) throw Error("offline");
			return { status, ok: status === 200, text: async () => "" };
		},
	});
	const packet = { seq: startingSequence, key: "peer", body: "AQ==" };
	assert.deepEqual(
		actual,
		expected.map((op) =>
			JSON.stringify(op === "lookup" ? { recover: packet } : packet),
		),
	);
	assert.equal(encrypted, 1);
	assert.equal(outcome === "ok", statuses.at(-1) === 200);
	if (statuses[0] === 403 && statuses[1] === 403)
		assert.equal(outcome, "refused");
	traces++;
}

for (const first of responses) {
	await check(1, [first], ["submit"]);
	if (!offline(first) && first !== 403) {
		await check(0, [first], ["submit"]);
		continue;
	}
	for (const second of responses) {
		if (!offline(second) && !(offline(first) && second === 403)) {
			await check(0, [first, second], ["submit", "lookup"]);
			continue;
		}
		for (const third of responses) {
			await check(
				0,
				[first, second, third],
				["submit", "lookup", second === 403 ? "submit" : "lookup"],
			);
		}
	}
}
console.log(
	"Verified",
	traces,
	"browser exchange traces against the generated script",
);
