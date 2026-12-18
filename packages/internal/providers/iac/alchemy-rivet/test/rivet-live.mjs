import { actor, setup } from "rivetkit";
import { setupTest } from "rivetkit/test";
import { createRivetHttpActor } from "../src/rivet-runtime.ts";
import { startFixtureEngine } from "./support/rivet-test-engine.js";
import { waitForHttpReady } from "./wait-for-http-ready.mts";

const token = "local-test-token";
const engine = await startFixtureEngine(token, 1);
const publicUrl = engine.endpoint;
const httpPort = engine.httpPort();

const callbacks = [];
const counter = actor({
	state: { n: 0 },
	actions: { increment: (context) => ++context.state.n },
});
const app = createRivetHttpActor({
	actorName: "web",
	entrypoint: () => {
		let requests = 0;
		return async (request) => {
			const body = request.method === "POST" ? `:${await request.text()}` : "";
			return new Response(
				`app:${new URL(request.url).pathname}:${++requests}${body}`,
			);
		};
	},
	authorize: ({ actorKey }) => actorKey[0] !== "tenant-b",
});
const registry = setup({
	use: { counter, web: app.actor },
	noWelcome: true,
	endpoint: publicUrl,
	token,
	startEngine: false,
	httpHost: "127.0.0.1",
	httpPort,
	shutdown: { gracePeriodMs: 2000, disableSignalHandlers: true },
});
try {
	await waitForHttpReady(publicUrl, engine.child);
	const { client } = await setupTest(
		{
			onTestFinished(callback) {
				callbacks.push(callback);
			},
		},
		registry,
	);
	const handle = client.counter.getOrCreate(["test"]);
	if ((await handle.increment()) !== 1 || (await handle.increment()) !== 2)
		throw new Error("Rivet actor state did not advance");
	const ok = await client.web.getOrCreate(["tenant-a"]).fetch("/hello");
	if (ok.status !== 200 || (await ok.text()) !== "app:/hello:1")
		throw new Error("Rivet did not invoke the bound application");
	const again = await client.web.getOrCreate(["tenant-a"]).fetch("/hello");
	if (again.status !== 200 || (await again.text()) !== "app:/hello:2")
		throw new Error(
			"Rivet did not preserve the application for the same actor",
		);
	const posted = await client.web.getOrCreate(["tenant-a"]).fetch("/post", {
		method: "POST",
		body: "streamed request body",
	});
	if (
		posted.status !== 200 ||
		(await posted.text()) !== "app:/post:3:streamed request body"
	)
		throw new Error("Rivet did not deliver the transferred request body");
	const other = await client.web.getOrCreate(["tenant-c"]).fetch("/hello");
	if (other.status !== 200 || (await other.text()) !== "app:/hello:1")
		throw new Error("Rivet shared the application between actors");
	const forbidden = await client.web.getOrCreate(["tenant-b"]).fetch("/hello");
	if (forbidden.status !== 403)
		throw new Error("Rivet actor authorization was bypassed");
	process.stdout.write("rivet3-live-ok");
} catch (error) {
	process.stderr.write(`Rivet engine log:\n${engine.log}\n`);
	throw error;
} finally {
	try {
		for (const callback of callbacks) await callback();
		await registry.shutdown();
	} finally {
		await engine.stop();
	}
}
