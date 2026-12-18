import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { NodeHttpClient } from "@effect/platform-node";
import {
	BINDLE_KV_WIT_INTERFACE,
	type BindleKvAsyncImports,
	instantiateBindleKvAsync,
} from "@hobo/runtime-core/bindle-kv-host";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	awsHttpBindings,
	createAwsBindleApplication,
} from "../src/aws-http-runtime.js";
import { createAwsDynamoKvStore } from "../src/aws-kv.js";
import { withAwsDynamoKv } from "../src/aws-kv-mapper.js";
import { compileProbe, witRoot } from "./component-probe.js";

const endpoint = process.env.HOBO_ALCHEMY_AWS_ENDPOINT;
const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
const tableName = process.argv[2];
if (!endpoint || !caPath || !tableName)
	throw new Error("emulator settings missing");
const directory = await mkdtemp(join(tmpdir(), "hobo-aws-kv-component-"));
try {
	const original = await readFile(
		join(witRoot, "wit/deps/hobo-keyvalue/hobo-keyvalue.wit"),
		"utf8",
	);
	const witPath = join(directory, "probe.wit");
	await writeFile(
		witPath,
		`${original}\nworld bridge-test { import store; export run: async func() -> string; }\n`,
	);
	const guest = `import { get, set, delete as remove } from '${BINDLE_KV_WIT_INTERFACE}';
export async function run() {
 const written = await set('component-key', new Uint8Array([4, 5]));
 const read = await get('component-key');
 const denied = await remove('component-key');
 return written.tag + ':' + read.tag + ':' + read.val[0] + ':' + denied.tag + ':' + denied.val;
}`;
	const { built, instantiate } = await compileProbe(
		directory,
		witPath,
		guest,
		["get", "set", "delete"].map(
			(operation) => `${BINDLE_KV_WIT_INTERFACE}#${operation}`,
		),
	);
	const credentials = {
		accessKeyId: Redacted.make("local"),
		secretAccessKey: Redacted.make("local"),
	};
	const layer = Layer.mergeAll(
		Endpoint.of(endpoint),
		Credentials.fromCredentials(credentials, "us-east-1"),
		NodeHttpClient.layerUndiciOptions({
			connect: { ca: await readFile(caPath), servername: "localhost" },
		}),
	);
	const store = createAwsDynamoKvStore({
		grant: {
			tableName,
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: `sha256:${"a".repeat(64)}`,
			grantEpoch: `sha256:${"b".repeat(64)}`,
			allow: ["get", "set"],
		},
		verify: () => true,
		layer,
	});
	const factory = (imports: BindleKvAsyncImports) =>
		instantiate(
			async (name: string) =>
				WebAssembly.compile(await readFile(join(directory, name))),
			imports,
		);
	const expectedDigest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
	const component = {
		digest: expectedDigest,
		imports: [BINDLE_KV_WIT_INTERFACE],
		instantiate: factory,
	};
	const definition = bindle("shop", (b) => {
		const sessions = b.kv().allow("get", "set");
		const web = b
			.web((context) => async () => {
				const host = awsHttpBindings(context).kvWit("sessions");
				const started = await instantiateBindleKvAsync(host, {
					component,
					verify: (candidate, selected) =>
						candidate.digest === expectedDigest &&
						candidate.instantiate === factory &&
						selected === host,
				});
				if (started.status !== "started")
					throw new Error(`component startup: ${started.status}`);
				return new Response(await started.value.run());
			})
			.with(sessionReplay({ enabled: false }))
			.dependsOn(sessions);
		return { sessions, web };
	});
	const app = createAwsBindleApplication({
		bindle: withAwsDynamoKv(definition, { sessions: true }),
		applicationName: "web",
		stores: { sessions: store },
		verifyBinding: () => true,
	});
	const response = await app.fetch(new Request("https://app.test/"));
	if (response.status !== 200)
		throw new Error(`application response: ${response.status}`);
	const value = await response.text();
	if (value !== "ok:ok:4:denied:forbidden")
		throw new Error(`unexpected component result: ${value}`);
	const stored = await store.get("component-key");
	if (stored?.length !== 2 || stored[0] !== 4 || stored[1] !== 5)
		throw new Error("component write was not persisted");
	const cleanup = createAwsDynamoKvStore({
		grant: {
			tableName,
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: `sha256:${"a".repeat(64)}`,
			grantEpoch: `sha256:${"b".repeat(64)}`,
			allow: ["delete"],
		},
		verify: () => true,
		layer,
	});
	await cleanup.delete("component-key");
	process.stdout.write("aws-kv-component-ok\n");
} finally {
	await rm(directory, { recursive: true, force: true });
}
