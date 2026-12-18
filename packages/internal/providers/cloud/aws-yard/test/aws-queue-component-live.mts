import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { NodeHttpClient } from "@effect/platform-node";
import { DURABLE_QUEUE_WIT_INTERFACE } from "@hobo/core";
import { createAtomicDurableQueue } from "@hobo/runtime-core/atomic-durable-queue";
import {
	type BindleQueueAsyncImports,
	instantiateBindleQueueAsync,
} from "@hobo/runtime-core/bindle-queue-component";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	awsHttpBindings,
	createAwsBindleApplication,
} from "../src/aws-http-runtime.js";
import { createAwsDynamoKvStore } from "../src/aws-kv.js";
import { createAwsQueueAtomicStore } from "../src/aws-queue-atomic-store.js";
import { withAwsDynamoDurableQueue } from "../src/aws-queue-mapper.js";
import { compileProbe, witRoot } from "./component-probe.js";

const endpoint = process.env.HOBO_ALCHEMY_AWS_ENDPOINT;
const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
const tableName = process.argv[2];
if (!endpoint || !caPath || !tableName)
	throw new Error("emulator settings missing");
const emulator = new URL(endpoint);
if (
	emulator.protocol !== "https:" ||
	!["localhost", "127.0.0.1", "[::1]"].includes(emulator.hostname)
)
	throw new Error("AWS emulator must use loopback HTTPS");
const directory = await mkdtemp(join(tmpdir(), "hobo-aws-queue-component-"));
try {
	const original = await readFile(
		join(witRoot, "wit/deps/hobo-queue/hobo-queue.wit"),
		"utf8",
	);
	const witPath = join(directory, "probe.wit");
	await writeFile(
		witPath,
		`${original}\nworld bridge-test { import queue; export run: async func() -> string; }\n`,
	);
	const expires = Date.now() + 600_000;
	const guest = `import { enqueue, dequeue, complete } from '${DURABLE_QUEUE_WIT_INTERFACE}';
const expires = ${expires}n;
const op = (nonce) => ({ id:'v1.${expires}.' + nonce, expiresAtMs:expires });
export async function run() {
 const written = await enqueue({ operation:op('abcdefghijklmn01'), message:{ idempotencyKey:'component-job', body:new Uint8Array([4,5]), attributes:[] } });
 const read = await dequeue({ operation:op('abcdefghijklmn02'), maxMessages:1, visibilityTimeoutMs:5000n });
 const item = read.val[0];
 const done = await complete({ operation:op('abcdefghijklmn03'), messageId:item.messageId, leaseId:item.leaseId });
 return written.tag + ':' + read.tag + ':' + item.body[0] + ':' + done.tag;
}`;
	const { built, instantiate } = await compileProbe(
		directory,
		witPath,
		guest,
		["limits", "enqueue", "dequeue", "complete", "release", "extend-lease"].map(
			(operation) => `${DURABLE_QUEUE_WIT_INTERFACE}#${operation}`,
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
	const atomic = createAwsQueueAtomicStore({
		grant,
		verify: () => true,
		layer,
	});
	const bounds = {
		nameBytes: 32,
		payloadBytes: 64,
		attributeCount: 2,
		attributeBytes: 32,
		batchSize: 2,
		delayMs: 1000,
		leaseMs: 10_000,
		operationWindowMs: 600_000,
		deliveryAttempts: 2,
		retainedMessages: 4,
		retainedReceipts: 20,
	};
	const queue = createAtomicDurableQueue({
		store: atomic,
		limits: bounds,
		now: Date.now,
	});
	const factory = (imports: BindleQueueAsyncImports) =>
		instantiate(
			async (name: string) =>
				WebAssembly.compile(await readFile(join(directory, name))),
			imports,
		);
	const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
	const component = {
		digest,
		imports: [DURABLE_QUEUE_WIT_INTERFACE],
		instantiate: factory,
	};
	const definition = bindle("queue-app", (b) => {
		const jobs = b.queue().allow("enqueue", "dequeue");
		const web = b
			.web((context) => async () => {
				const host = awsHttpBindings(context).queueWit("jobs");
				const started = await instantiateBindleQueueAsync(host, {
					component,
					verify: (candidate, selected) =>
						candidate.digest === digest &&
						candidate.instantiate === factory &&
						selected === host,
				});
				if (started.status !== "started")
					throw new Error(`component startup: ${started.status}`);
				return new Response(await started.value.run());
			})
			.with(sessionReplay({ enabled: false }))
			.dependsOn(jobs);
		return { jobs, web };
	});
	const app = createAwsBindleApplication({
		bindle: withAwsDynamoDurableQueue(definition, { jobs: true }),
		applicationName: "web",
		stores: { jobs: queue },
		verifyBinding: () => true,
	});
	const response = await app.fetch(new Request("https://app.test/"));
	const value = await response.text();
	if (response.status !== 200 || value !== "committed:committed:4:committed")
		throw new Error(`queue component response: ${response.status}: ${value}`);
	const reopened = createAtomicDurableQueue({
		store: createAwsQueueAtomicStore({ grant, verify: () => true, layer }),
		limits: bounds,
		now: Date.now,
	});
	const replay = await reopened.enqueue({
		operation: { id: `v1.${expires}.abcdefghijklmn01`, expiresAtMs: expires },
		message: {
			idempotencyKey: "component-job",
			body: new Uint8Array([4, 5]),
			attributes: [],
		},
	});
	if (
		replay.status !== "committed" ||
		replay.value.idempotencyKey !== "component-job"
	)
		throw new Error("queue operation was not persisted");
	await createAwsDynamoKvStore({ grant, verify: () => true, layer }).delete(
		"queue-state",
	);
	process.stdout.write("aws-queue-component-ok\n");
} finally {
	await rm(directory, { recursive: true, force: true });
}
