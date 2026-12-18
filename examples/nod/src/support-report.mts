import { randomUUID } from "node:crypto";
import { revision } from "./images.ts";
import { localNodStatus } from "./status.mts";

export function formatLocalNodSupportReport(
	status: Pick<
		Awaited<ReturnType<typeof localNodStatus>>,
		"observedAt" | "status" | "reason" | "ownerAccess" | "model"
	>,
) {
	return [
		"Nod local support report",
		`Correlation ID: ${randomUUID()}`,
		`Expected Nod revision: ${revision}`,
		`Observed: ${status.observedAt}`,
		`Reachability: ${status.status}`,
		`Reason: ${status.reason}`,
		`Owner access: ${status.ownerAccess}`,
		`Model: ${status.model}`,
	].join("\n");
}

if (import.meta.main) {
	console.log(formatLocalNodSupportReport(await localNodStatus()));
}
