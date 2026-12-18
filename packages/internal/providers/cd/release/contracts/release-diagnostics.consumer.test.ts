import { create, toJson } from "@bufbuild/protobuf";
import { ReasonStructuredDetailSchema } from "@hobo/cd-core";
import { expect, it } from "vitest";
import { validateReasonStructuredDetail } from "../src/index.js";
import contract from "./release-diagnostics.pact.json" with { type: "json" };

for (const { description, request, response } of contract.interactions) {
	it(description, () => {
		const detail = create(
			ReasonStructuredDetailSchema,
			request.contents.content,
		);
		const validated = validateReasonStructuredDetail(detail);
		expect(
			validated ? toJson(ReasonStructuredDetailSchema, validated) : null,
		).toEqual(response[0]?.contents.content);
	});
}
