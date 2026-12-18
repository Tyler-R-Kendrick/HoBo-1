import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parsePactDocument } from "@hobo/testing-contract-harness";

const PACT_PATH = fileURLToPath(
	new URL("../pacts/cd_argocd_control.pact.json", import.meta.url),
);

export const argocdControlPact = parsePactDocument(
	JSON.parse(readFileSync(PACT_PATH, "utf8")),
	PACT_PATH,
);

export const PACT_TOKEN = "synthetic-token";
