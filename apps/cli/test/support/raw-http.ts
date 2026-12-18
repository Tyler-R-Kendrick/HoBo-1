import { request } from "node:http";

export function rawRequest(
	url: string,
	options: Readonly<{ host?: string; method?: string; body?: Buffer }> = {},
): Promise<number> {
	const target = new URL(url);
	return new Promise((resolve, reject) => {
		const req = request(
			{
				hostname: target.hostname,
				port: target.port,
				path: `${target.pathname}${target.search}`,
				method: options.method ?? "GET",
				headers: options.host === undefined ? {} : { host: options.host },
			},
			(res) => {
				res.resume();
				res.on("end", () => resolve(res.statusCode ?? 0));
			},
		);
		req.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "EPIPE" || error.code === "ECONNRESET") return;
			reject(error);
		});
		req.end(options.body);
	});
}
