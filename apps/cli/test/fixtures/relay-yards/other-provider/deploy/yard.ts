import { camp } from "@hobo/camps";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { yard as yardCatalog } from "@hobo/yards/catalog";
import { hostedCache } from "../../../../../../relay/deploy/connections.js";

export default configureYard(
	yardCatalog("relay-fixture", {
		provider: "netlify",
		properties: { project: "relay-fixture", repository: "example/hobo" },
		camps: [camp("preview", { envType: "preview" })],
	}),
	hostedCache,
);
