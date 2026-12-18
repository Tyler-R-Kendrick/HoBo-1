export type {
	CdActionContext,
	CdActionEndpoint,
	CdActionMount,
	CdOperatorSession,
} from "./cd-actions.js";
export type { ProjectReader } from "./projects.js";
export {
	type CdHttpMount,
	type CdHttpRequest,
	type CdHttpResponse,
	type ControlApiServer,
	type ControlApiServerOptions,
	createActionListener,
	createControlApiServer,
	PayloadTooLargeError,
} from "./server.js";

// public-contract: the package identity consumers and tests assert.
export const HOBO_CONTROL_API_PACKAGE = "@hobo/ui-control-api";

export type { OperationsMount } from "./operations.js";
