import { createRivetDocumentActor } from "@hobo/runtime-rivet";
import { setup } from "rivetkit";

export const documents = createRivetDocumentActor({
	actorName: "documents",
	semanticDigest: `sha256:${"d".repeat(64)}`,
	maxInFlight: 2,
	timeoutMs: 5000,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
export const registry = setup({
	use: { documents: documents.actor },
	noWelcome: true,
	startEngine: false,
	shutdown: { gracePeriodMs: 2000 },
});
