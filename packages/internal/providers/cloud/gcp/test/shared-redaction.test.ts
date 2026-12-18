import { LONG_TOKEN_RUN_PROFILE } from "@hobo/redaction";
import { describeRedaction } from "../../../../testing/conformance/test/cloud-redaction.js";

import { GCP_REDACTION_PROFILE, redactGcpText } from "../src/resolvers.js";

describeRedaction(
	"redactGcpText",
	redactGcpText,
	GCP_REDACTION_PROFILE,
	LONG_TOKEN_RUN_PROFILE,
);
