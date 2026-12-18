import { connect, createServer } from "node:net";

export const nodPort = 4312;

export function createIngress(host = "server", port = nodPort) {
	const relay = createServer({ allowHalfOpen: true }, (client) => {
		const upstream = connect({ host, port, allowHalfOpen: true });
		const close = () => {
			client.destroy();
			upstream.destroy();
		};
		for (const socket of [client, upstream]) {
			socket.on("error", close);
			socket.on("close", close);
			socket.setTimeout(1_800_000, close);
		}
		client.pipe(upstream).pipe(client);
	});
	relay.maxConnections = 256;
	return relay;
}

export async function ready(port = nodPort) {
	const response = await fetch(`http://127.0.0.1:${port}/api/session`, {
		headers: { accept: "application/json" },
		redirect: "manual",
		signal: AbortSignal.timeout(4000),
	});
	await response.body?.cancel();
	return (
		response.status === 401 &&
		response.headers.get("content-type")?.split(";")[0] === "application/json"
	);
}

if (import.meta.main) {
	if (process.argv[2] === "--check") process.exitCode = (await ready()) ? 0 : 1;
	else createIngress().listen(nodPort, "0.0.0.0");
}
