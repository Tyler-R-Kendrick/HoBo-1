import { LONG_TOKEN_RUN_PROFILE } from "@hobo/redaction";
import { describeRedaction } from "../../../../testing/conformance/test/cloud-redaction.js";

import {
	HOSTINGER_REDACTION_PROFILE,
	redactHostingerText,
} from "../src/resolvers.js";

describeRedaction(
	"redactHostingerText",
	redactHostingerText,
	HOSTINGER_REDACTION_PROFILE,
	LONG_TOKEN_RUN_PROFILE,
);
