import { fromBinary, toJson } from "@bufbuild/protobuf";
import { expect, expectTypeOf, it } from "vitest";
import {
	type ParsedBindleDeploymentRequest,
	parseBindleDeploymentRequest as parseWireRequest,
} from "../src/_generated/cue/broker/parse.js";
import type { BindleDeploymentRequest as WireRequest } from "../src/_generated/cue/broker/types.js";
import { BindleDeploymentRequestSchema } from "../src/_generated/yard_placement_pb.js";
import {
	buildDeploymentRequestFromParts,
	encodeBindleDeploymentRequest,
	LOCAL_HOST_PROVIDER_ID,
} from "../src/index.js";
import { deploymentRequestFromWire } from "../src/yard-placement/request-boundary.js";
import { placementYard } from "./support/placement-yard.js";

it("builds the domain request only from a wire request the CUE parser returned", () => {
	const request = buildDeploymentRequestFromParts({
		bindleName: "shop",
		yard: placementYard("yard:local-main", LOCAL_HOST_PROVIDER_ID),
		resources: [{ resourceId: "api", port: "http", features: [] }],
	});
	const wire = toJson(
		BindleDeploymentRequestSchema,
		fromBinary(
			BindleDeploymentRequestSchema,
			encodeBindleDeploymentRequest(request),
		),
		{ alwaysEmitImplicit: true, useProtoFieldName: true },
	);
	expect(deploymentRequestFromWire(parseWireRequest(wire))).toEqual(request);
	expectTypeOf(deploymentRequestFromWire)
		.parameter(0)
		.toEqualTypeOf<ParsedBindleDeploymentRequest>();
	expectTypeOf<WireRequest>().not.toExtend<ParsedBindleDeploymentRequest>();
	expectTypeOf<ParsedBindleDeploymentRequest>().toExtend<WireRequest>();
});
