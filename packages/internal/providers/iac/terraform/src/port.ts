import type { JsonIacProvider, ProviderPort } from "@hobo/core";
import { createPortDescriptor } from "@hobo/core";
import type { JsonValue } from "@hobo/core/json";

export const IAC_TERRAFORM_INTERFACE = "hobo:iac/provider";

export interface IacProvider extends JsonIacProvider {
	readonly binary: string;
	readonly toolchainVersion: string;
	readonly stateBackend: JsonValue;
}

const terraformPortDescriptor = createPortDescriptor({
	kind: "provider",
	name: "iac-terraform",
	interface: IAC_TERRAFORM_INTERFACE,
	stability: "preview",
});
if (terraformPortDescriptor.kind !== "provider") {
	throw new Error("iac-terraform port must be a provider port");
}
export const IAC_TERRAFORM_PORT: ProviderPort =
	terraformPortDescriptor as ProviderPort;
