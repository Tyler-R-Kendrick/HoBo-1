import { createHash } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import { isIP } from "node:net";
import { canonicalDomain, type DomainIntent } from "./routes.js";

export async function propagation(
	intent: DomainIntent,
	resolver: Pick<Resolver, "resolveTxt" | "resolveCname"> = new Resolver({
		timeout: 3000,
		tries: 2,
	}),
) {
	const host = canonicalDomain(intent.host);
	const [proof, targets] = await Promise.allSettled([
		resolver.resolveTxt(`_hobo.${host}`),
		resolver.resolveCname(host),
	]);
	const challengeMatched =
		proof.status === "fulfilled" &&
		proof.value.some((parts) => parts.join("") === intent.proof);
	const target =
		targets.status === "fulfilled" && targets.value.length === 1
			? targets.value[0]
			: undefined;
	let propagated = false;
	if (target)
		try {
			propagated =
				canonicalDomain(target) === canonicalDomain(intent.desired.target);
		} catch {
			propagated = false;
		}
	return {
		challengeMatched,
		propagated,
		observed: proof.status === "fulfilled" && targets.status === "fulfilled",
	};
}

export function probeOwnedIngress(
	name: string,
	endpoint: Readonly<{
		address: string;
		port: number;
		expectedSha256: string;
		ca?: string;
	}>,
	signal?: AbortSignal,
) {
	const host = canonicalDomain(name);
	if (
		!isIP(endpoint.address) ||
		!Number.isSafeInteger(endpoint.port) ||
		endpoint.port < 1 ||
		endpoint.port > 65535 ||
		!/^[a-f0-9]{64}$/u.test(endpoint.expectedSha256)
	)
		throw new Error("Use a verified ingress address and response digest");
	const expected = endpoint.expectedSha256;
	return new Promise<boolean>((resolve) => {
		const req = request(
			{
				method: "GET",
				host: endpoint.address,
				servername: host,
				port: endpoint.port,
				path: "/",
				headers: { Host: host },
				rejectUnauthorized: true,
				ca: endpoint.ca,
				agent: false,
				signal: signal
					? AbortSignal.any([signal, AbortSignal.timeout(5000)])
					: AbortSignal.timeout(5000),
			},
			(res) => {
				if (res.statusCode !== 200) {
					res.destroy();
					resolve(false);
					return;
				}
				let bytes = 0;
				const hash = createHash("sha256");
				res.on("data", (chunk: Buffer) => {
					bytes += chunk.byteLength;
					if (bytes > 1_048_576) {
						resolve(false);
						res.destroy();
						return;
					}
					hash.update(chunk);
				});
				res.on("error", () => resolve(false));
				res.on("end", () =>
					resolve(res.complete && hash.digest("hex") === expected),
				);
				res.on("close", () => {
					if (!res.complete) resolve(false);
				});
			},
		);
		req.on("error", () => resolve(false));
		req.end();
	});
}

export async function observeIngress(
	intent: DomainIntent,
	endpoint: Parameters<typeof probeOwnedIngress>[1],
	signal?: AbortSignal,
) {
	const evidence = await propagation(intent);
	const httpsHealthy =
		evidence.observed &&
		evidence.challengeMatched &&
		evidence.propagated &&
		!signal?.aborted &&
		(await probeOwnedIngress(intent.host, endpoint, signal));
	return { ...evidence, httpsHealthy };
}
