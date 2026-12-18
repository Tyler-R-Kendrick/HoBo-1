import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Credentials from "@alchemy.run/aws/Credentials";
import * as Endpoint from "@alchemy.run/aws/Endpoint";
import { NodeHttpClient } from "@effect/platform-node";
import {
	instantiateNotificationAsync,
	NOTIFICATION_WIT_INTERFACE,
	type NotificationAsyncImports,
} from "@hobo/runtime-core/notification-wit-host";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	awsHttpBindings,
	createAwsBindleApplication,
} from "../src/aws-http-runtime.js";
import { createAwsNotificationPublisher } from "../src/aws-notification.js";
import { withAwsSnsNotification } from "../src/aws-notification-mapper.js";
import { compileProbe, witRoot } from "./component-probe.js";

const endpoint = process.env.HOBO_ALCHEMY_AWS_ENDPOINT;
const caPath = process.env.HOBO_ALCHEMY_AWS_CA;
const topicName = process.argv[2];
const body = process.argv[3];
if (!endpoint || !caPath || !topicName || !body)
	throw new Error("emulator settings missing");
const url = new URL(endpoint);
if (
	url.protocol !== "https:" ||
	!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
)
	throw new Error("AWS emulator must use loopback HTTPS");
const directory = await mkdtemp(
	join(tmpdir(), "hobo-aws-notification-component-"),
);
try {
	const original = await readFile(
		join(witRoot, "wit/deps/hobo-notification/hobo-notification.wit"),
		"utf8",
	);
	const witPath = join(directory, "probe.wit");
	await writeFile(
		witPath,
		`${original}\nworld bridge-test { import notification; export run: async func() -> string; }\n`,
	);
	const guest = `import { send } from '${NOTIFICATION_WIT_INTERFACE}';
export async function run() {
 const accepted = await send({attemptId:'abcdefghijklmnop',body:${JSON.stringify(body)}});
 const denied = await send({attemptId:'bad',body:'denied'});
 return accepted.tag + ':' + denied.tag + ':' + (denied.val || '');
}`;
	const { built, instantiate } = await compileProbe(directory, witPath, guest, [
		`${NOTIFICATION_WIT_INTERFACE}#send`,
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
	const publisher = createAwsNotificationPublisher({
		grant: {
			topicName,
			accountId: "000000000000",
			partition: "aws",
			region: "us-east-1",
			resourceEpoch: epoch,
			grantEpoch: epoch,
		},
		verify: () => true,
		layer,
	});
	const factory = (imports: NotificationAsyncImports) =>
		instantiate(
			async (name: string) =>
				WebAssembly.compile(await readFile(join(directory, name))),
			imports,
		);
	const digest = `sha256:${createHash("sha256").update(built.component).digest("hex")}`;
	const component = {
		digest,
		imports: [NOTIFICATION_WIT_INTERFACE],
		instantiate: factory,
	};
	const definition = bindle("notify-app", (b) => {
		const alerts = b.notify().allow("send");
		const web = b
			.web((context) => async () => {
				const host = awsHttpBindings(context).notifyWit("alerts");
				const started = await instantiateNotificationAsync(host, {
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
			.dependsOn(alerts);
		return { alerts, web };
	});
	const app = createAwsBindleApplication({
		bindle: withAwsSnsNotification(definition, { alerts: true }),
		applicationName: "web",
		stores: { alerts: publisher },
		verifyBinding: (claim) =>
			claim.kind === "notify" && claim.grant.topicName === topicName,
	});
	const response = await app.fetch(new Request("https://app.test"));
	const result = await response.text();
	if (
		response.status !== 200 ||
		result !== "accepted:rejected:invalid-argument"
	)
		throw new Error(`notification component result: ${result}`);
	process.stdout.write("aws-notification-component-ok\n");
} finally {
	await rm(directory, { recursive: true, force: true });
}
