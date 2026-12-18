import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	ArtifactRefSchema,
	FreightManifestRecordSchema,
} from "@hobo/cd-core";
import {
	createArtifactStore,
	createArtifactVerifier,
} from "@hobo/cd-core/artifacts";
import {
	context,
	MemoryEventStore,
	T0,
	TENANT,
} from "@hobo/cd-core/testing/artifacts";
import { describe, expect, it } from "vitest";
import {
	type HttpInteraction,
	pactTransport,
} from "../../../../cd/core/test/artifacts/http-pact.js";
import { artifactRegistryVerifiers } from "../src/artifacts/index.js";
import registryPact from "./artifacts.registries.pact.json" with {
	type: "json",
};

const REGISTRIES: readonly HttpInteraction[] = registryPact.interactions;
describe("artifact verifier → registries (artifacts.registries.pact.json)", () => {
	it("is a v4 HTTP Pact covering every registered ecosystem", () => {
		expect(registryPact.metadata.pactSpecification.version).toBe("4.0.0");
		expect(REGISTRIES).toHaveLength(8);
	});

	it("verifies one artifact per ecosystem from the contracted responses", async () => {
		const pact = pactTransport(
			REGISTRIES,
			REGISTRIES.map((item) => item.description),
		);
		const deps = {
			store: new MemoryEventStore(),
			tenant: TENANT,
			now: () => T0,
		};
		const artifacts = createArtifactStore({ backend: "memory" }, deps);
		const pkg = new TextEncoder().encode(registryPact.metadata.bytes);
		const stored = await artifacts.put(
			pkg,
			{
				name: "pkg",
				kind: ArtifactKind.PACKAGE,
				mediaType: "application/octet-stream",
			},
			context(),
		);
		const oci = REGISTRIES[0]?.request.path.split("/").at(-1) ?? "";
		const ref = (
			name: string,
			ecosystem: string,
			coordinate: string,
			digest = stored.digest,
		) =>
			create(ArtifactRefSchema, {
				name,
				kind: ArtifactKind.PACKAGE,
				digest,
				coordinate,
				ecosystem,
			});
		const verifier = createArtifactVerifier({
			registries: artifactRegistryVerifiers,
			...deps,
			artifacts,
			http: pact.http,
		});
		const outcome = await verifier.verify(
			create(FreightManifestRecordSchema, {
				artifacts: [
					ref("api-image", "oci", `ghcr.io/acme/api:1.2.3@${oci}`, oci),
					ref("npm", "npm", "pkg:npm/%40acme/api@1.2.3"),
					ref(
						"acme_api-1.2.3-py3-none-any.whl",
						"pypi",
						"pkg:pypi/acme-api@1.2.3",
					),
					ref("nuget", "nuget", "pkg:nuget/Acme.Api@1.2.3"),
					ref("jar", "maven", "pkg:maven/com.acme/api@1.2.3"),
					ref("crate", "cargo", "pkg:cargo/serde@1.0.1"),
					ref("gem", "rubygems", "pkg:gem/rack@3.1.8"),
				],
			}),
			context(),
		);
		expect(pact.failures).toEqual([]);
		expect(
			outcome.ok
				? []
				: outcome.reasons.map(
						(reason) => `${reason.subject}: ${reason.code} ${reason.message}`,
					),
		).toEqual([]);
		expect(new Set(pact.used)).toEqual(
			new Set(REGISTRIES.map((item) => item.description)),
		);
		expect(new Set(pact.hosts)).toEqual(
			new Set([
				"ghcr.io",
				"registry.npmjs.org",
				"pypi.org",
				"api.nuget.org",
				"repo.maven.apache.org",
				"index.crates.io",
				"rubygems.org",
			]),
		);
	});
});
