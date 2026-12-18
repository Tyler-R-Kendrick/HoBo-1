import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { NodeHttpClient } from "@effect/platform-node";
import {
	BINDLE_BUCKET_WIT_INTERFACE,
	type BindleBucketAsyncImports,
	instantiateBindleBucketAsync,
} from "@hobo/runtime-core/bindle-bucket-host";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	awsHttpBindings,
	createAwsBindleApplication,
} from "../src/aws-http-runtime.js";
import { createAwsS3Store } from "../src/aws-s3.js";
import { withAwsS3 } from "../src/aws-s3-mapper.js";
import { compileProbe, witRoot } from "./component-probe.js";

const endpoint = process.env.HOBO_ALCHEMY_AWS_ENDPOINT;
const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
const bucketName = process.argv[2];
if (!endpoint || !bucketName) throw new Error("emulator settings missing");
const emulator = new URL(endpoint);
if (
	!["localhost", "127.0.0.1", "[::1]"].includes(emulator.hostname) ||
	(emulator.protocol !== "http:" && emulator.protocol !== "https:") ||
	(emulator.protocol === "https:" && !caPath)
)
	throw new Error("emulator must be loopback HTTP or HTTPS with a CA");
const directory = await mkdtemp(join(tmpdir(), "hobo-aws-bucket-component-"));
try {
	const original = await readFile(
		join(witRoot, "wit/deps/hobo-blobstore/hobo-blobstore.wit"),
		"utf8",
	);
	const witPath = join(directory, "probe.wit");
	await writeFile(
		witPath,
		`${original}\nworld bridge-test { import store; export run: async func() -> string; }\n`,
	);
	const objectDigest = `sha256:${createHash("sha256")
		.update(new Uint8Array([4, 5]))
		.digest("hex")}`;
	const maxBody = new Uint8Array(20_480).fill(37);
	const maxDigest = `sha256:${createHash("sha256").update(maxBody).digest("hex")}`;
	const oversizedDigest = `sha256:${createHash("sha256")
		.update(new Uint8Array(20_481))
		.digest("hex")}`;
	const guest = `import { read, write, delete as remove } from '${BINDLE_BUCKET_WIT_INTERFACE}';
export async function run() {
 const object = { name:'component-object', contentType:'application/octet-stream', digest:'${objectDigest}', size:2n, body:new Uint8Array([4,5]) };
 const written = await write(object);
 const value = await read(object.name);
 const denied = await remove(object.name);
 const maximum = { name:'component-maximum', contentType:'application/octet-stream', digest:'${maxDigest}', size:20480n, body:new Uint8Array(20480).fill(37) };
 const maxWritten = await write(maximum);
 const maxRead = await read(maximum.name);
 const oversized = { name:'component-oversized', contentType:'application/octet-stream', digest:'${oversizedDigest}', size:20481n, body:new Uint8Array(20481) };
 const rejected = await write(oversized);
 return written.tag + ':' + value.tag + ':' + value.val.body[0] + ':' + denied.tag + ':' + denied.val + ':' + maxWritten.tag + ':' + maxRead.tag + ':' + maxRead.val.body.length + ':' + maxRead.val.body[20479] + ':' + rejected.tag + ':' + rejected.val;
}`;
	const { built, instantiate } = await compileProbe(
		directory,
		witPath,
		guest,
		["read", "write", "delete"].map(
			(operation) => `${BINDLE_BUCKET_WIT_INTERFACE}#${operation}`,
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
		caPath && emulator.protocol === "https:"
			? NodeHttpClient.layerUndiciOptions({
					connect: { ca: await readFile(caPath), servername: "localhost" },
				})
			: FetchHttpClient.layer,
	);
	const grant = {
		bucketName,
		accountId: "000000000000",
		region: "us-east-1",
		resourceEpoch: `sha256:${"a".repeat(64)}`,
		grantEpoch: `sha256:${"b".repeat(64)}`,
	};
	const store = createAwsS3Store({
		grant: { ...grant, allow: ["read", "write"] },
		verify: () => true,
		layer,
	});
	const factory = (imports: BindleBucketAsyncImports) =>
		instantiate(
			async (name: string) =>
				WebAssembly.compile(await readFile(join(directory, name))),
			imports,
		);
	const expectedDigest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
	const component = {
		digest: expectedDigest,
		imports: [BINDLE_BUCKET_WIT_INTERFACE],
		instantiate: factory,
	};
	const definition = bindle("shop", (b) => {
		const assets = b.bucket().allow("read", "write");
		const web = b
			.web((context) => async () => {
				const host = awsHttpBindings(context).bucketWit("assets");
				const started = await instantiateBindleBucketAsync(host, {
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
			.dependsOn(assets);
		return { assets, web };
	});
	const app = createAwsBindleApplication({
		bindle: withAwsS3(definition, { assets: true }),
		applicationName: "web",
		stores: { assets: store },
		verifyBinding: () => true,
	});
	const response = await app.fetch(new Request("https://app.test/"));
	if (response.status !== 200)
		throw new Error(`application response: ${response.status}`);
	const value = await response.text();
	if (
		value !== "ok:ok:4:denied:forbidden:ok:ok:20480:37:denied:invalid-argument"
	)
		throw new Error(`unexpected component result: ${value}`);
	const stored = await store.read("component-object");
	if (stored?.body.length !== 2 || stored.body[0] !== 4 || stored.body[1] !== 5)
		throw new Error("component object was not persisted");
	const storedMaximum = await store.read("component-maximum");
	if (
		storedMaximum?.body.length !== maxBody.length ||
		!storedMaximum.body.every((byte) => byte === 37)
	)
		throw new Error("maximum-sized component object was not persisted");
	if (await store.read("component-oversized"))
		throw new Error("oversized component object reached the bucket");
	const cleanup = createAwsS3Store({
		grant: { ...grant, allow: ["delete"] },
		verify: () => true,
		layer,
	});
	await cleanup.delete("component-object");
	await cleanup.delete("component-maximum");
	process.stdout.write("aws-bucket-component-ok\n");
} finally {
	await rm(directory, { recursive: true, force: true });
}
