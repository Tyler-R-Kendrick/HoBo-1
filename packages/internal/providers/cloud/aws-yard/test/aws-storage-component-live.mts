import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { NodeHttpClient } from "@effect/platform-node";
import { BINDLE_BUCKET_WIT_INTERFACE } from "@hobo/runtime-core/bindle-bucket-host";
import { BINDLE_KV_WIT_INTERFACE } from "@hobo/runtime-core/bindle-kv-host";
import {
	type BindleStorageAsyncImports,
	instantiateBindleStorageAsync,
} from "@hobo/runtime-core/bindle-storage-component";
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
import { createAwsS3Store } from "../src/aws-s3.js";
import { withAwsS3 } from "../src/aws-s3-mapper.js";
import { compileProbe, witRoot } from "./component-probe.js";

const endpoint = process.env.HOBO_ALCHEMY_AWS_ENDPOINT;
const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
const tableName = process.argv[2];
const bucketName = process.argv[3];
if (!endpoint || !caPath || !tableName || !bucketName)
	throw new Error("emulator settings missing");
const directory = await mkdtemp(join(tmpdir(), "hobo-aws-storage-component-"));
try {
	for (const name of ["keyvalue", "blobstore"]) {
		const dependency = join(directory, "deps", `hobo-${name}`);
		await mkdir(dependency, { recursive: true });
		await writeFile(
			join(dependency, `hobo-${name}.wit`),
			await readFile(
				join(witRoot, "wit", "deps", `hobo-${name}`, `hobo-${name}.wit`),
			),
		);
	}
	await writeFile(
		join(directory, "probe.wit"),
		`package hobo:storage-test@0.1.0;\nworld bridge-test { import ${BINDLE_KV_WIT_INTERFACE}; import ${BINDLE_BUCKET_WIT_INTERFACE}; export run: async func() -> string; }\n`,
	);
	const objectDigest = `sha256:${createHash("sha256")
		.update(new Uint8Array([4, 5]))
		.digest("hex")}`;
	const guest = `import { get, set } from '${BINDLE_KV_WIT_INTERFACE}';
import { read, write } from '${BINDLE_BUCKET_WIT_INTERFACE}';
export async function run() {
 const a = await set('composed-key', new Uint8Array([7]));
 const b = await write({ name:'composed-object', contentType:'application/octet-stream', digest:'${objectDigest}', size:2n, body:new Uint8Array([4,5]) });
 const c = await get('composed-key');
 const d = await read('composed-object');
 return a.tag + ':' + b.tag + ':' + c.val[0] + ':' + d.val.body[0];
}`;
	const { built, instantiate } = await compileProbe(
		directory,
		directory,
		guest,
		["get", "set", "delete"]
			.map((operation) => `${BINDLE_KV_WIT_INTERFACE}#${operation}`)
			.concat(
				["read", "write", "delete"].map(
					(operation) => `${BINDLE_BUCKET_WIT_INTERFACE}#${operation}`,
				),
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
	const epochs = {
		resourceEpoch: `sha256:${"a".repeat(64)}`,
		grantEpoch: `sha256:${"b".repeat(64)}`,
	};
	const tableGrant = {
		tableName,
		accountId: "000000000000",
		partition: "aws",
		region: "us-east-1",
		...epochs,
	};
	const bucketGrant = {
		bucketName,
		accountId: "000000000000",
		region: "us-east-1",
		...epochs,
	};
	const kv = createAwsDynamoKvStore({
		grant: { ...tableGrant, allow: ["get", "set"] },
		verify: () => true,
		layer,
	});
	const bucket = createAwsS3Store({
		grant: { ...bucketGrant, allow: ["read", "write"] },
		verify: () => true,
		layer,
	});
	const factory = (imports: BindleStorageAsyncImports) =>
		instantiate(
			async (name: string) =>
				WebAssembly.compile(await readFile(join(directory, name))),
			imports,
		);
	const expectedDigest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
	const component = {
		digest: expectedDigest,
		imports: [BINDLE_KV_WIT_INTERFACE, BINDLE_BUCKET_WIT_INTERFACE],
		instantiate: factory,
	};
	const definition = bindle("shop", (b) => {
		const sessions = b.kv().allow("get", "set");
		const assets = b.bucket().allow("read", "write");
		const web = b
			.web((context) => async () => {
				const resources = awsHttpBindings(context);
				const kvHost = resources.kvWit("sessions");
				const bucketHost = resources.bucketWit("assets");
				const started = await instantiateBindleStorageAsync(
					kvHost,
					bucketHost,
					{
						component,
						verify: (candidate, hosts) =>
							candidate.digest === expectedDigest &&
							candidate.instantiate === factory &&
							hosts.kv === kvHost &&
							hosts.bucket === bucketHost,
					},
				);
				if (started.status !== "started")
					throw new Error(`component startup: ${started.status}`);
				return new Response(await started.value.run());
			})
			.with(sessionReplay({ enabled: false }))
			.dependsOn(sessions, assets);
		return { sessions, assets, web };
	});
	const app = createAwsBindleApplication({
		bindle: withAwsS3(withAwsDynamoKv(definition, { sessions: true }), {
			assets: true,
		}),
		applicationName: "web",
		stores: { sessions: kv, assets: bucket },
		verifyBinding: () => true,
	});
	const response = await app.fetch(new Request("https://app.test/"));
	if (response.status !== 200)
		throw new Error(`application response: ${response.status}`);
	const value = await response.text();
	if (value !== "ok:ok:7:4")
		throw new Error(`unexpected component result: ${value}`);
	const savedKv = await kv.get("composed-key");
	const savedObject = await bucket.read("composed-object");
	if (savedKv?.[0] !== 7 || !savedObject || savedObject.body[0] !== 4)
		throw new Error("component writes were not persisted");
	await createAwsDynamoKvStore({
		grant: { ...tableGrant, allow: ["delete"] },
		verify: () => true,
		layer,
	}).delete("composed-key");
	await createAwsS3Store({
		grant: { ...bucketGrant, allow: ["delete"] },
		verify: () => true,
		layer,
	}).delete("composed-object");
	process.stdout.write("aws-storage-component-ok\n");
} finally {
	await rm(directory, { recursive: true, force: true });
}
