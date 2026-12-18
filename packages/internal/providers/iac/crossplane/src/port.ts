import type { JsonIacProvider, ProviderPort } from "@hobo/core";
import { createPortDescriptor } from "@hobo/core";

export const IAC_CROSSPLANE_INTERFACE = "hobo:iac/provider";

export interface IacProvider extends JsonIacProvider {
	readonly model: string;
}

const crossplanePortDescriptor = createPortDescriptor({
	kind: "provider",
	name: "iac-crossplane",
	interface: IAC_CROSSPLANE_INTERFACE,
	stability: "preview",
});
if (crossplanePortDescriptor.kind !== "provider") {
	throw new Error("iac-crossplane port must be a provider port");
}
export const IAC_CROSSPLANE_PORT: ProviderPort =
	crossplanePortDescriptor as ProviderPort;
