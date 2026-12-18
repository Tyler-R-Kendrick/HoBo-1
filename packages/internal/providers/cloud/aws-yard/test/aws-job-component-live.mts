import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { NodeHttpClient } from "@effect/platform-node";
import { instantiateNamedBindleAsync } from "@hobo/runtime-core/bindle-named-component";
import type { JobWitHost } from "@hobo/runtime-core/job-wit-host";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { renderNamedBindleImports } from "../../../../runtime/wit/src/named-bindings.js";
import { createAwsBatchJobSubmitter } from "../src/aws-batch-job.js";
import { withAwsBatchJobs } from "../src/aws-batch-job-mapper.js";
import {
	awsHttpBindings,
	createAwsBindleApplication,
} from "../src/aws-http-runtime.js";
import { compileProbe } from "./component-probe.js";

const endpoint = process.env.HOBO_ALCHEMY_AWS_ENDPOINT;
const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
const queueName = process.argv[2];
const definitionName = process.argv[3];
const reportQueueName = process.argv[4];
const reportDefinitionName = process.argv[5];
if (
	!endpoint ||
	!caPath ||
	!queueName ||
	!definitionName ||
	!reportQueueName ||
	!reportDefinitionName
)
	throw new Error("emulator settings missing");
const url = new URL(endpoint);
if (
	url.protocol !== "https:" ||
	!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
)
	throw new Error("AWS emulator must use loopback HTTPS");
const directory = await mkdtemp(join(tmpdir(), "hobo-aws-job-component-"));
try {
	const declarations = renderNamedBindleImports([
		{ name: "worker", kind: "job" },
		{ name: "reports", kind: "job" },
	]);
	const witPath = join(directory, "probe.wit");
	await writeFile(
		witPath,
		`package hobo:aws-named-test@0.1.0; world bridge-test { ${declarations} export run: async func() -> string; }\n`,
	);
	const guest = `import { submit as worker } from 'worker';
import { submit as reports } from 'reports';
export async function run() {
 const first = await worker({attemptId:'component_attempt_1234',payload:new Uint8Array([3,2,1])});
 const second = await reports({attemptId:'component_attempt_5678',payload:new Uint8Array([8,9])});
 if (first.tag !== 'accepted' || second.tag !== 'accepted') return first.tag + ':' + second.tag;
 return first.val.receipt + ':' + second.val.receipt;
}`;
	const { built, instantiate } = await compileProbe(directory, witPath, guest, [
		"worker#submit",
		"reports#submit",
	]);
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
	const epoch = `sha256:${"a".repeat(64)}`;
	const submitter = createAwsBatchJobSubmitter({
		grant: {
			queueName,
			definitionName,
			definitionRevision: "1",
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: epoch,
			grantEpoch: epoch,
		},
		verify: () => true,
		layer,
	});
	const reportSubmitter = createAwsBatchJobSubmitter({
		grant: {
			queueName: reportQueueName,
			definitionName: reportDefinitionName,
			definitionRevision: "1",
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: epoch,
			grantEpoch: epoch,
		},
		verify: () => true,
		layer,
	});
	const factory = (imports: {
		readonly worker: JobWitHost;
		readonly reports: JobWitHost;
	}) =>
		instantiate(
			async (name: string) =>
				WebAssembly.compile(await readFile(join(directory, name))),
			imports,
		);
	const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
	const component = {
		digest,
		imports: ["worker", "reports"],
		instantiate: factory,
	};
	const definition = bindle("job-app", (b) => {
		const worker = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		const reports = b
			.job()
			.with(sessionReplay({ enabled: false }))
			.allow("submit");
		const web = b
			.web((context) => async () => {
				const host = awsHttpBindings(context).jobWit("worker");
				const reportHost = awsHttpBindings(context).jobWit("reports");
				const started = await instantiateNamedBindleAsync(
					{
						worker: { kind: "job", host },
						reports: { kind: "job", host: reportHost },
					},
					{
						component,
						verify: (candidate, selected) =>
							candidate.digest === digest &&
							candidate.instantiate === factory &&
							selected.worker.host === host &&
							selected.reports.host === reportHost,
					},
				);
				if (started.status !== "started")
					throw new Error(`component startup: ${started.status}`);
				return new Response(await started.value.run());
			})
			.with(sessionReplay({ enabled: false }))
			.dependsOn(worker, reports);
		return { worker, reports, web };
	});
	const app = createAwsBindleApplication({
		bindle: withAwsBatchJobs(definition, { worker: true, reports: true }),
		applicationName: "web",
		stores: { worker: submitter, reports: reportSubmitter },
		verifyBinding: (claim) =>
			claim.kind === "job" &&
			((claim.grant.queueName === queueName &&
				claim.grant.definitionName === definitionName) ||
				(claim.grant.queueName === reportQueueName &&
					claim.grant.definitionName === reportDefinitionName)),
	});
	const response = await app.fetch(new Request("https://app.test"));
	const receipt = await response.text();
	if (
		response.status !== 200 ||
		!/^[A-Za-z0-9-]{1,128}:[A-Za-z0-9-]{1,128}$/u.test(receipt)
	)
		throw new Error(`job component result: ${response.status}: ${receipt}`);
	process.stdout.write(`aws-job-component:${receipt}\n`);
} finally {
	await rm(directory, { recursive: true, force: true });
}
