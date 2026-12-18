import { Worker } from "node:worker_threads";
import {
	type CloudReceipt,
	type CloudSource,
	requireConsent,
} from "./contract.js";
import { deployNetlify } from "./netlify.js";

export type { CloudReceipt } from "./contract.js";

export async function deployCloud(
	input: CloudSource & { provider: "cloudflare" | "netlify" },
): Promise<CloudReceipt> {
	requireConsent(input);
	if (input.provider === "netlify") return deployNetlify(input);
	if (input.provider !== "cloudflare")
		throw new Error("Choose a supported cloud.");
	const env: Record<string, string> = {};
	for (const name of [
		"NODE_USE_ENV_PROXY",
		"HTTPS_PROXY",
		"HTTP_PROXY",
		"NO_PROXY",
		"NODE_EXTRA_CA_CERTS",
	]) {
		const value = process.env[name];
		if (value) env[name] = value;
	}
	return new Promise((resolve, reject) => {
		const packaged = import.meta.url.endsWith(".mjs");
		const worker = new Worker(
			new URL(packaged ? "./cloud.mjs" : "./worker.ts", import.meta.url),
			{
				env,
				execArgv: packaged
					? []
					: [
							"--import",
							new URL(
								"../../../../../../../scripts/lib/ts-loader.mts",
								import.meta.url,
							).href,
						],
				workerData: input,
			},
		);
		const fail = () =>
			reject(
				new Error("The Cloudflare deployment stopped before confirmation."),
			);
		worker.once("error", fail);
		worker.once("exit", fail);
		worker.once(
			"message",
			(message: { result: CloudReceipt } | { error: string }) => {
				if ("result" in message) resolve(message.result);
				else reject(new Error(message.error));
			},
		);
	});
}
