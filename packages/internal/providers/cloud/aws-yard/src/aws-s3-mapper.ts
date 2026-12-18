import type { Providers } from "@alchemy.run/aws";
import type {
	AlchemyPrimitiveMapper,
	BindleForAlchemy,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy-contracts/errors";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy-contracts/target-selection";
import { awsBindleMappers } from "./aws.js";

export function awsBoundedS3() {
	return Object.freeze({
		provider: "aws",
		option: "bounded-s3",
		config: Object.freeze({
			runtime: "node-js",
			digest: "sha256",
			maxObjectBytes: 1_048_576,
		}),
	});
}
export function withAwsS3<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	choices: Readonly<Record<string, true>>,
): BindleForAlchemy<Entrypoint, Requirements> {
	return withAlchemyTargetSelection(
		bindle,
		choices,
		"bucket",
		"S3",
		awsBoundedS3(),
	);
}
export function awsS3BindleMappers<Entrypoint, Requirements>(
	base = awsBindleMappers<Entrypoint, Requirements>(),
) {
	const bucket: AlchemyPrimitiveMapper<Entrypoint, Requirements, Providers> = {
		...base.bucket,
		operations: ["read", "write", "delete"],
		annotations: ["aws:bounded-s3"],
		limitations: [
			"Bounded Node.js objects and async HoBo blobstore bindings require a verified AWS HTTP application.",
			"The async component host limits bodies to 20 KiB and names to 512 UTF-8 bytes.",
			"Synchronous WASI blobstore, blob events, presigned URLs and versioning are unsupported. The host must enforce IAM and reconcile uncertain mutations.",
		],
		validate(input) {
			base.bucket.validate?.(input);
			const annotations = input.declaration.annotations;
			const annotation = annotations[0];
			const fields: Partial<Record<string, PropertyDescriptor>> =
				annotation === undefined
					? {}
					: Object.getOwnPropertyDescriptors(annotation.config);
			if (
				annotations.length !== 1 ||
				annotation?.provider !== "aws" ||
				annotation.option !== "bounded-s3" ||
				Object.keys(fields).length !== 3 ||
				fields.runtime?.value !== "node-js" ||
				fields.digest?.value !== "sha256" ||
				fields.maxObjectBytes?.value !== 1_048_576
			)
				throw new AlchemyIacError(
					"PRIMITIVE_UNSUPPORTED",
					"S3 objects require the explicit bounded Node.js runtime choice",
				);
		},
	};
	return Object.freeze({ ...base, bucket });
}
