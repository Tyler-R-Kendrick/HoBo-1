import { createFlow } from "./flow.js";
import { webTransport } from "./web-transport.js";

const base = new URL("../", self.location.href);
const flow = createFlow(
	{ returnUrl: base.href },
	webTransport,
	new URL("github/", base).href,
);
self.onmessage = async ({ data, ports }) => {
	const port = ports[0];
	if (!port) return;
	try {
		const { action, body } = data;
		const callback = action === "callback" || action === "installed";
		const url = new URL("/api/live/github/" + action, base);
		if (callback) url.search = new URLSearchParams(body).toString();
		const result = await flow.handle(
			new Request(
				url,
				callback ? {} : { method: "POST", body: JSON.stringify(body) },
			),
		);
		if (callback) {
			const location = result.headers.get("location");
			if (!location) throw Error();
			port.postMessage({ value: { location } });
		} else {
			const value = await result.json();
			port.postMessage(result.ok ? { value } : { error: value.error });
		}
	} catch {
		port.postMessage({ error: "GitHub did not confirm this step. Try again." });
	} finally {
		port.close();
	}
};
