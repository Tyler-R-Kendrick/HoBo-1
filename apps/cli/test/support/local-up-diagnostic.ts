import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
} from "../../src/json.js";

export function localUpDiagnostic(error: Error | JsonObject | null): string {
	if (error === null) return "anonymous local up failed (no child details)";
	const child = error;
	const exit =
		"code" in child &&
		isJsonNumber(child.code) &&
		Number.isInteger(child.code) &&
		child.code >= 0 &&
		child.code <= 255
			? String(child.code)
			: "unknown";
	const signals = ["SIGTERM", "SIGKILL", "SIGINT"];
	const signal =
		"signal" in child &&
		isJsonString(child.signal) &&
		signals.includes(child.signal)
			? child.signal
			: "none-or-unknown";
	let category = "unclassified";
	if (
		"stdout" in child &&
		isJsonString(child.stdout) &&
		child.stdout.length <= 1_048_576
	) {
		try {
			const body: unknown = JSON.parse(child.stdout);
			if (isJsonObject(body)) {
				const result = body;
				const message = isJsonString(result.message) ? result.message : "";
				if (result.code === "HOBO_UP_INPUTS_CHANGED")
					category = "inputs-changed";
				else if (result.code === "HOBO_UP_BROKER_REJECTED")
					category = "broker-rejected";
				else if (message.includes("Local deployment exited before readiness"))
					category = "worker-exited-before-ready";
				else if (message.includes("Local deployment did not become ready"))
					category = "startup-deadline";
				else if (message.includes("Local deployment control failed"))
					category = "control-request-failed";
				else if (
					message.includes("Local HTTP server failed its readiness probe")
				)
					category = "readiness-probe-failed";
				else if (result.code === "HOBO_UP_FAILED") category = "up-failed";
			}
		} catch {
			category = "unclassified";
		}
	}
	return `anonymous local up failed (exit=${exit}, signal=${signal}, category=${category})`;
}
