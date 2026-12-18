import { LONG_TOKEN_RUN_PROFILE } from "@hobo/redaction";
import { describeRedaction } from "../../../../testing/conformance/test/cloud-redaction.js";

import {
	DIGITALOCEAN_REDACTION_PROFILE,
	redactDigitalOceanText,
} from "../src/resolvers.js";

describeRedaction(
	"redactDigitalOceanText",
	redactDigitalOceanText,
	DIGITALOCEAN_REDACTION_PROFILE,
	LONG_TOKEN_RUN_PROFILE,
);
