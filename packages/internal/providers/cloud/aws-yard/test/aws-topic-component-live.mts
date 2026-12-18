import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { NodeHttpClient } from "@effect/platform-node";
import { DURABLE_MESSAGING_WIT_INTERFACE } from "@hobo/core";
import { createAtomicTopicPort } from "@hobo/runtime-core/atomic-topic-port";
import {
	type DurableMessagingAsyncImports,
	instantiateDurableMessagingAsync,
} from "@hobo/runtime-core/durable-messaging-host";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import type { BindleEntrypoint } from "../../../../core/bindles/src/types.js";
import {
	awsHttpBindings,
	createAwsBindleApplication,
} from "../src/aws-http-runtime.js";
import { createAwsDynamoKvStore } from "../src/aws-kv.js";
import { createAwsTopicAtomicStore } from "../src/aws-queue-atomic-store.js";
import { withAwsDynamoDurableTopicBus } from "../src/aws-topic-bus-mapper.js";
import { withAwsDynamoDurableTopic } from "../src/aws-topic-mapper.js";
import { compileProbe, witRoot } from "./component-probe.js";

const endpoint = process.env.HOBO_ALCHEMY_AWS_ENDPOINT;
const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
const tableName = process.argv[2];
const disjoint = process.argv[3] === "disjoint";
const shared = process.argv[3] === "bus" || disjoint;
const secondTable = process.argv[4] ?? "";
if (!endpoint || !caPath || !tableName)
	throw new Error("emulator settings missing");
if (disjoint && !secondTable) throw new Error("second topic table missing");
const emulator = new URL(endpoint);
if (
	emulator.protocol !== "https:" ||
	!["localhost", "127.0.0.1", "[::1]"].includes(emulator.hostname)
)
	throw new Error("AWS emulator must use loopback HTTPS");
const directory = await mkdtemp(join(tmpdir(), "hobo-aws-topic-component-"));
try {
	const original = await readFile(
		join(witRoot, "wit/deps/hobo-durable-messaging/hobo-durable-messaging.wit"),
		"utf8",
	);
	const witPath = join(directory, "probe.wit");
	await writeFile(
		witPath,
		`${original}\nworld bridge-test { import messaging; export run: async func() -> string; }\n`,
	);
	const expires = Date.now() + 600_000;
	const primary = shared ? "events" : "orders";
	const guest = `import { limits, publish } from '${DURABLE_MESSAGING_WIT_INTERFACE}';
const expires = ${expires}n;
const op = (nonce) => ({ id:'v1.${expires}.' + nonce, expiresAtMs:expires });
export async function run() {
 const bounds = await limits();
 const allowed = await publish({operation:op('abcdefghijklmn01'),topic:'${primary}',message:{id:'component-event',subject:'created',payload:new Uint8Array([4,7]),attributes:[]}});
 const second = ${shared ? "await publish({operation:op('abcdefghijklmn03'),topic:'dead',message:{id:'component-dead',subject:'created',payload:new Uint8Array([8]),attributes:[]}})" : "null"};
 const denied = await publish({operation:op('abcdefghijklmn02'),topic:'other',message:{id:'forbidden',subject:'created',payload:new Uint8Array([9]),attributes:[]}});
 return bounds.tag + ':' + allowed.tag + (second ? ':' + second.tag : '') + ':' + denied.tag;
}`;
	const { built, instantiate } = await compileProbe(
		directory,
		witPath,
		guest,
		["limits", "publish"].map(
			(name) => `${DURABLE_MESSAGING_WIT_INTERFACE}#${name}`,
		),
	);
	const layer = Layer.mergeAll(
		Endpoint.of(endpoint),
		Credentials.fromCredentials(
			{
				accessKeyId: Redacted.make("local"),
				secretAccessKey: Redacted.make("local"),
			},
			"us-east-1",
		),
		NodeHttpClient.layerUndiciOptions({
			connect: { ca: await readFile(caPath), servername: "localhost" },
		}),
	);
	const grant = {
		tableName,
		accountId: "000000000000",
		partition: "aws",
		region: "us-east-1",
		resourceEpoch: `sha256:${"a".repeat(64)}`,
		grantEpoch: `sha256:${"b".repeat(64)}`,
		allow: ["get", "set", "delete"] as const,
	};
	const store = createAwsTopicAtomicStore({ grant, verify: () => true, layer });
	const secondGrant = disjoint ? { ...grant, tableName: secondTable } : grant;
	const secondStore = disjoint
		? createAwsTopicAtomicStore({
				grant: secondGrant,
				verify: () => true,
				layer,
			})
		: store;
	const port = createAtomicTopicPort({
		store,
		scope: { tenant: "tenant", instance: "app" },
		semanticDigest: `sha256:${"c".repeat(64)}`,
		topic: primary,
		additionalTopics: shared && !disjoint ? ["dead"] : [],
		now: Date.now,
		authorize: () => true,
	});
	const provision = await port.ensureTopic({
		operation: { id: `v1.${expires}.abcdefghijklmn00`, expiresAtMs: expires },
		topic: primary,
	});
	if (provision.status !== "committed")
		throw new Error("topic provisioning failed");
	const deadPort = shared
		? createAtomicTopicPort({
				store: secondStore,
				scope: { tenant: "tenant", instance: "app" },
				semanticDigest: `sha256:${"c".repeat(64)}`,
				topic: "dead",
				additionalTopics: disjoint ? [] : ["events"],
				now: Date.now,
				authorize: () => true,
			})
		: undefined;
	if (deadPort) {
		const dead = await deadPort.ensureTopic({
			operation: { id: `v1.${expires}.abcdefghijklmn04`, expiresAtMs: expires },
			topic: "dead",
		});
		if (dead.status !== "committed")
			throw new Error("dead-letter topic provisioning failed");
	}
	const before = await store.load();
	const secondBefore = disjoint ? await secondStore.load() : undefined;
	const factory = (imports: DurableMessagingAsyncImports) =>
		instantiate(
			async (name: string) =>
				WebAssembly.compile(await readFile(join(directory, name))),
			imports,
		);
	const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
	const component = {
		digest,
		imports: [DURABLE_MESSAGING_WIT_INTERFACE],
		instantiate: factory,
	};
	const entrypoint: BindleEntrypoint = (context) => async () => {
		const bindings = awsHttpBindings(context);
		const host = disjoint ? bindings.topicsWit() : bindings.topicWit("events");
		const started = await instantiateDurableMessagingAsync(host, {
			component,
			verify: (candidate, selected) =>
				candidate.digest === digest &&
				candidate.instantiate === factory &&
				selected === host,
		});
		if (started.status !== "started")
			throw new Error(`component startup: ${started.status}`);
		return new Response(await started.value.run());
	};
	const app =
		shared && deadPort
			? (() => {
					const definition = bindle("topic-app", (b) => {
						const events = b.topic().allow("publish");
						const dead = b.topic().allow("publish");
						const web = b
							.web(entrypoint)
							.with(sessionReplay({ enabled: false }))
							.dependsOn(events, dead);
						return { events, dead, web };
					});
					return createAwsBindleApplication({
						bindle: disjoint
							? withAwsDynamoDurableTopic(definition, {
									events: true,
									dead: true,
								})
							: withAwsDynamoDurableTopicBus(definition, ["events", "dead"]),
						applicationName: "web",
						stores: { events: port, dead: deadPort },
						verifyBinding: () => true,
					});
				})()
			: (() => {
					const definition = bindle("topic-app", (b) => {
						const events = b.topic().allow("publish");
						const web = b
							.web(entrypoint)
							.with(sessionReplay({ enabled: false }))
							.dependsOn(events);
						return { events, web };
					});
					return createAwsBindleApplication({
						bindle: withAwsDynamoDurableTopic(definition, { events: true }),
						applicationName: "web",
						stores: { events: port },
						verifyBinding: () => true,
					});
				})();
	const response = await app.fetch(new Request("https://app.test/"));
	const value = await response.text();
	if (
		response.status !== 200 ||
		value !==
			(shared
				? "available:committed:committed:unknown"
				: "available:committed:unknown")
	)
		throw new Error(`topic component response: ${response.status}: ${value}`);
	const after = await store.load();
	if (
		before.status !== "available" ||
		after.status !== "available" ||
		after.revision !== before.revision + (shared && !disjoint ? 2 : 1)
	)
		throw new Error("denied topic publication changed the journal");
	if (disjoint) {
		const secondAfter = await secondStore.load();
		if (
			secondBefore?.status !== "available" ||
			secondAfter.status !== "available" ||
			secondAfter.revision !== secondBefore.revision + 1
		)
			throw new Error(
				"component did not route to the second topic table exactly once",
			);
	}
	const replay = await port.publish({
		operation: { id: `v1.${expires}.abcdefghijklmn01`, expiresAtMs: expires },
		topic: primary,
		message: {
			id: "component-event",
			subject: "created",
			payload: new Uint8Array([4, 7]),
			attributes: [],
		},
	});
	if (
		replay.status !== "committed" ||
		replay.value.messageId !== "component-event"
	)
		throw new Error("topic operation was not persisted");
	await createAwsDynamoKvStore({ grant, verify: () => true, layer }).delete(
		"topic-state",
	);
	if (disjoint)
		await createAwsDynamoKvStore({
			grant: secondGrant,
			verify: () => true,
			layer,
		}).delete("topic-state");
	process.stdout.write("aws-topic-component-ok\n");
} finally {
	await rm(directory, { recursive: true, force: true });
}
