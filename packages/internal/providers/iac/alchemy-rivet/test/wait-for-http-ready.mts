import type { ChildProcess } from "node:child_process";

export async function waitForHttpReady(
	url: string,
	child: Pick<ChildProcess, "exitCode" | "signalCode">,
	timeoutMs = 30_000,
): Promise<void> {
	if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
		throw new RangeError("invalid HTTP readiness timeout");
	const target = new URL(url);
	if (target.protocol !== "http:" || target.hostname !== "127.0.0.1")
		throw new TypeError("HTTP readiness requires a loopback address");
	const deadline = performance.now() + timeoutMs;
	while (performance.now() < deadline) {
		if (child.exitCode !== null || child.signalCode !== null)
			throw new Error("HTTP server process exited before becoming ready");
		let received = false;
		try {
			const response = await fetch(target, {
				signal: AbortSignal.timeout(
					Math.max(1, Math.min(500, Math.ceil(deadline - performance.now()))),
				),
			});
			await response.arrayBuffer();
			received = true;
		} catch {
			received = false;
		}
		if (child.exitCode !== null || child.signalCode !== null)
			throw new Error("HTTP server process exited before becoming ready");
		const remaining = deadline - performance.now();
		if (received && remaining > 0) return;
		if (remaining > 0)
			await new Promise((resolve) =>
				setTimeout(resolve, Math.min(100, remaining)),
			);
	}
	throw new Error("HTTP server did not become ready before its deadline");
}
