import { startAwsHttpServer } from "@hobo/yard-aws/http-server";
import { identifyCheckoutDeployment } from "./application.js";
import { checkoutSource } from "./aws-source.js";

identifyCheckoutDeployment("AWS Lambda");
await startAwsHttpServer(checkoutSource);
