import type { JsonIacProvider, ProviderPort } from "@hobo/core";
import { createPortDescriptor } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";

export const IAC_PULUMI_INTERFACE = "hobo:iac/provider";

export interface IacProvider extends JsonIacProvider {
	readonly pulumiVersion: string;
	readonly stateBackend: JsonValue;
}

const pulumiPortDescriptor = createPortDescriptor({
	kind: "provider",
	name: "iac-pulumi",
	interface: IAC_PULUMI_INTERFACE,
	stability: "preview",
});
if (pulumiPortDescriptor.kind !== "provider") {
	throw new Error("iac-pulumi port must be a provider port");
}
export const IAC_PULUMI_PORT: ProviderPort =
	pulumiPortDescriptor as ProviderPort;
