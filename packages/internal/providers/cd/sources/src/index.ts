import type { CdFactories } from "@hobo/cd-core";
import { createFreightSources } from "@hobo/cd-core/sources";
import { createHealthSources } from "@hobo/cd-core/verification";
import { createCloudWatchSource } from "./cloudwatch.js";
import { createDatadogSource } from "./datadog.js";
import { createNewRelicSource } from "./newrelic.js";
import { createPrometheusSource } from "./prometheus.js";
import { webhookReceivers } from "./receivers.js";

export const sourceAdapterFactories = {
	createFreightSources: (deps) =>
		createFreightSources({
			...deps,
			webhookReceivers: [...webhookReceivers, ...(deps.webhookReceivers ?? [])],
		}),
	createHealthSources: (deps) => [
		...createHealthSources(deps),
		createPrometheusSource(deps),
		createDatadogSource(deps),
		createNewRelicSource(deps),
		createCloudWatchSource(deps),
	],
} satisfies Pick<CdFactories, "createFreightSources" | "createHealthSources">;

export * from "./cloudwatch.js";
export * from "./datadog.js";
export { healthSourceIds } from "./health-ids.js";
export * from "./newrelic.js";
export * from "./prometheus.js";
export { webhookReceivers } from "./receivers.js";
export { registerHealthSources } from "./registered.js";
export * from "./sigv4.js";
