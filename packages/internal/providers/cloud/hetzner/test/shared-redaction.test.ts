import { LONG_TOKEN_RUN_PROFILE } from "@hobo/redaction";
import { describeRedaction } from "../../../../testing/conformance/test/cloud-redaction.js";

import {
	HETZNER_REDACTION_PROFILE,
	redactHetznerText,
} from "../src/resolvers.js";

describeRedaction(
	"redactHetznerText",
	redactHetznerText,
	HETZNER_REDACTION_PROFILE,
	LONG_TOKEN_RUN_PROFILE,
);
