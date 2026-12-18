import { AZURE_PROVIDER_TARGET } from "@hobo/cloud-azure";
import { camp } from "@hobo/camps";
import { yard } from "@hobo/yards/catalog";

export const topology = yard("{{name}}-yard", {
	provider: AZURE_PROVIDER_TARGET,
	network: [
		"{{network}}",
	],
	camps: [
		camp("{{campName}}"),
	],
});
