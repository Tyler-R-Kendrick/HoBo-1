import type { CredentialResolver } from "@hobo/cd-core";
import type { HttpTransport } from "@hobo/core";
import type { ProviderYard } from "@hobo/yards";
import type { ApplicationBundle, ApplicationSpec } from "./application.js";

export type YardRelease = Readonly<{
	yard: ProviderYard;
	tenant: string;
	station: string;
	junction: string;
	camp: string;
	environment: string;
	productId: string;
	app: ApplicationBundle;
	freight: string;
	artifactDigest: string;
	image?: string;
	owner: string;
	projectionDigest?: string | undefined;
	fence: bigint;
	signal: AbortSignal;
	credentials: CredentialResolver;
	http: HttpTransport;
}>;

export type YardObservation = Readonly<{
	physicalId: string;
	artifactDigest: string;
	ready: boolean;
}>;

export type YardOperation = Readonly<{
	apply: () => Promise<string>;
	observe: () => Promise<YardObservation | undefined>;
}>;

export type YardDelivery = Readonly<{
	mode: "prebuilt";
	bindingKey?: string | undefined;
	projectionDigest?:
		| ((
				input: Pick<
					YardRelease,
					"app" | "freight" | "artifactDigest" | "image" | "owner"
				>,
		  ) => string | Promise<string>)
		| undefined;
	yard: ProviderYard;
	productId: string;
	kinds: readonly ApplicationSpec["kind"][];
	prepare: (release: YardRelease) => YardOperation;
}>;
