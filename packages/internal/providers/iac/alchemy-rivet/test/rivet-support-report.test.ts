import { readFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { CATALOG_ROWS } from "../../../../core/bindles/src/types.js";
import { describeRivetPrimitiveSupport } from "../src/rivet-catalog.js";

it("covers the primitive catalog and only advertises exported Rivet mapper paths", () => {
	const report = describeRivetPrimitiveSupport(CATALOG_ROWS, {});
	expect(report.map(({ kind }) => kind)).toEqual(
		CATALOG_ROWS.map(({ factory }) => factory),
	);
	const manifest = JSON.parse(
		readFileSync(new URL("../package.json", import.meta.url), "utf8"),
	) as { exports: Record<string, { types: string; default: string }> };
	const paths = report.flatMap(({ reason }) =>
		Array.from(
			reason.matchAll(/@hobo(?:-labs)?\/iac-alchemy-rivet\/([a-z0-9-]+)/gu),
			(match) => match[1],
		),
	);
	expect(paths.length).toBeGreaterThan(0);
	for (const path of paths)
		expect(Object.hasOwn(manifest.exports, `./${path}`)).toBe(true);
});

it("distinguishes a native WebSocket binding from a mapped Bindle", () => {
	const [socket] = describeRivetPrimitiveSupport(
		[{ factory: "websocket", allowVerbs: ["accept", "connect", "send"] }],
		{},
	);
	expect(socket?.status).toBe("unsupported");
	expect(socket?.reason).toContain("No verified Rivet Bindle WebSocket mapper");
	expect(socket?.reason).toContain("createRivetWebSocketBindleMapper");
	expect(socket?.reason).toContain("createRivetWebSocketKvBindleMappers");
	expect(socket?.reason).toContain(
		"@hobo-labs/platform-sdk/provisioning/alchemy/rivet",
	);
	expect(socket?.reason).toContain(
		"outbound connections require an endpoint verifier and session replay remains unsupported",
	);
});

it("identifies opt-in storage and messaging mappers without claiming they are selected", () => {
	const choices = [
		["kv", "createRivetBindleKvMappers"],
		["bucket", "createRivetBindleBucketMappers"],
		["queue", "createRivetDurableQueueMapper"],
		["topic", "createRivetBindleMessagingMappers"],
		["external", "createRivetExternalPoolMappers"],
	] as const;
	const report = describeRivetPrimitiveSupport(
		choices.map(([factory]) => ({ factory, allowVerbs: [] })),
		{},
	);
	for (let index = 0; index < choices.length; index++) {
		const choice = choices[index];
		const row = report[index];
		if (!choice || !row) throw new Error("missing support row");
		expect(row.status).toBe("unsupported");
		expect(row.reason).toContain(choice[1]);
		expect(row.reason).toContain(
			"@hobo-labs/platform-sdk/provisioning/alchemy/rivet",
		);
		if (choice[0] === "topic")
			expect(row.reason).toContain(
				"@hobo-labs/platform-sdk/provisioning/alchemy/rivet/bindle-messaging-mapper",
			);
	}
});

it("identifies the standalone and HTTP scheduler and job mappers", () => {
	const report = describeRivetPrimitiveSupport(
		[
			{ factory: "schedule", allowVerbs: [] },
			{ factory: "job", allowVerbs: ["submit"] },
		],
		{},
	);
	expect(report[0]?.status).toBe("unsupported");
	expect(report[0]?.reason).toContain("createRivetSchedulerMapper");
	expect(report[0]?.reason).toContain(
		"@hobo-labs/platform-sdk/provisioning/alchemy/rivet/scheduler-mapper",
	);
	expect(report[0]?.reason).toContain("createRivetHttpSchedulerMappers");
	expect(report[0]?.reason).toContain(
		"@hobo-labs/platform-sdk/provisioning/alchemy/rivet/http-scheduler-mapper",
	);
	expect(report[1]?.status).toBe("unsupported");
	expect(report[1]?.reason).toContain("createRivetJobMapper");
	expect(report[1]?.reason).toContain(
		"@hobo-labs/platform-sdk/provisioning/alchemy/rivet/job-mapper",
	);
	expect(report[1]?.reason).toContain("createRivetHttpJobMappers");
	expect(report[1]?.reason).toContain(
		"@hobo-labs/platform-sdk/provisioning/alchemy/rivet/http-job-mapper",
	);
	expect(report[1]?.reason).toContain("job completion is not reported");
});

it("identifies document and project mapper entry points without selecting them", () => {
	const report = describeRivetPrimitiveSupport(
		[
			{ factory: "data", allowVerbs: [] },
			{ factory: "project", allowVerbs: [] },
		],
		{},
	);
	expect(report[0]?.status).toBe("unsupported");
	expect(report[0]?.reason).toContain("createRivetDocumentMapper");
	expect(report[0]?.reason).toContain("createRivetHttpDocumentMappers");
	expect(report[0]?.reason).toContain("not query or administration");
	expect(report[1]?.status).toBe("unsupported");
	expect(report[1]?.reason).toContain("rivetNamespaceBindleMappers");
	expect(report[1]?.reason).toContain(
		"@hobo-labs/platform-sdk/provisioning/alchemy/rivet/namespace",
	);
	expect(report[1]?.reason).toContain(
		"does not bind ownership or resource dependencies",
	);
});

it.each(["map", "join", "unshift", "iterator"] as const)(
	"retains Rivet capability reasons when Array %s changes",
	(method) => {
		const catalog = [
			{ factory: "topic", allowVerbs: ["publish", "subscribe"] },
			{ factory: "future-kind", allowVerbs: [] },
		];
		const mappers = {
			topic: {
				resourceTypes: ["Rivet.DurableObject"],
				operations: ["publish"],
				annotations: [],
				bindsEntrypoint: false,
				limitations: ["Custom publisher only."],
				build: () => Effect.die("support reporting must not build"),
			},
		};
		const nativeMap = Array.prototype.map;
		const nativeJoin = Array.prototype.join;
		const nativeUnshift = Array.prototype.unshift;
		const nativeIterator = Array.prototype[Symbol.iterator];
		let report: ReturnType<typeof describeRivetPrimitiveSupport> | undefined;
		try {
			if (method === "map")
				Reflect.set(
					Array.prototype,
					"map",
					// oxlint-disable-next-line anti-slop/no-unknown-parameters -- Preserve arbitrary native callbacks in this test.
					function (this: { kind?: string }[], callback: unknown) {
						if (this[0]?.kind === "topic") return [];
						// oxlint-disable-next-line anti-slop/no-reflect-apply -- Delegate unrelated native calls unchanged.
						return Reflect.apply(nativeMap, this, [callback]);
					},
				);
			if (method === "join")
				Reflect.set(
					Array.prototype,
					"join",
					function (this: string[], separator: string) {
						if (this[0] === "subscribe") return "hidden";
						// oxlint-disable-next-line anti-slop/no-reflect-apply -- Delegate unrelated native calls unchanged.
						return Reflect.apply(nativeJoin, this, [separator]);
					},
				);
			if (method === "unshift")
				Reflect.set(
					Array.prototype,
					"unshift",
					function (this: string[], ...values: string[]) {
						if (this[0] === "Custom publisher only.") return this.length;
						// oxlint-disable-next-line anti-slop/no-reflect-apply -- Delegate unrelated native calls unchanged.
						return Reflect.apply(nativeUnshift, this, values);
					},
				);
			if (method === "iterator")
				Reflect.set(
					Array.prototype,
					Symbol.iterator,
					function (this: string[]) {
						if (this[0] === "Custom publisher only.")
							return (function* () {})();
						// oxlint-disable-next-line anti-slop/no-reflect-apply -- Delegate unrelated native calls unchanged.
						return Reflect.apply(nativeIterator, this, []);
					},
				);
			report = describeRivetPrimitiveSupport(catalog, mappers);
		} finally {
			Reflect.set(Array.prototype, "map", nativeMap);
			Reflect.set(Array.prototype, "join", nativeJoin);
			Reflect.set(Array.prototype, "unshift", nativeUnshift);
			Reflect.set(Array.prototype, Symbol.iterator, nativeIterator);
		}
		expect(report).toHaveLength(2);
		expect(report?.[0]).toMatchObject({
			kind: "topic",
			status: "partial",
			supportedOperations: ["publish"],
			unsupportedOperations: ["subscribe"],
			limitations: ["Custom publisher only."],
			reason: "Unsupported operations: subscribe. Custom publisher only.",
		});
		expect(report?.[1]).toMatchObject({
			kind: "future-kind",
			status: "unsupported",
			reason: "No Rivet Bindle mapping is implemented for this primitive.",
		});
	},
);

it("writes Rivet support rows as dense own data", () => {
	const catalog = [{ factory: "future-kind", allowVerbs: [] }];
	const previous = Object.getOwnPropertyDescriptor(Array.prototype, "0");
	let calls = 0;
	let report: ReturnType<typeof describeRivetPrimitiveSupport> | undefined;
	try {
		Object.defineProperty(Array.prototype, "0", {
			configurable: true,
			set() {
				calls++;
			},
		});
		report = describeRivetPrimitiveSupport(catalog, {});
	} finally {
		if (previous) Object.defineProperty(Array.prototype, "0", previous);
		else Reflect.deleteProperty(Array.prototype, "0");
	}
	expect(calls).toBe(0);
	expect(Object.getOwnPropertyDescriptor(report, "0")?.value.kind).toBe(
		"future-kind",
	);
});
