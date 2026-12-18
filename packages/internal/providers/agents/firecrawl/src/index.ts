import { type ConnectorSymbol, defineConnector } from "@hobo/bindles/connector";

export const firecrawl: ConnectorSymbol = defineConnector({
	kind: "connector-definition",
	id: "firecrawl",
	origin: "https://api.firecrawl.dev",
	auth: {
		protocol: "auth.md",
		discovery: "https://www.firecrawl.dev/auth.md",
	},
	capabilities: ["search", "scrape", "map", "extract"] as const,
});

export const HOBO_CONNECTOR_FIRECRAWL_PACKAGE = "@hobo/agents-firecrawl";
