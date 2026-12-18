import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	formatSecretStoreBinding,
	githubSubjectMismatch,
	parseSecretStoreBinding,
	RELAY_SECRET_PATH,
	readSecretStoreBinding,
	SecretStoreBindingSchema,
} from "../src/index.js";

function bindingJson(
	fields: Readonly<Record<string, string | undefined>> = {},
): string {
	return JSON.stringify({
		kind: "infisical-cloud-attach",
		endpoint: "https://app.infisical.com",
		projectId: "relay-project",
		deployProjectId: "deploy-project",
		environment: "prod",
		secretPath: "/hobo-ci-relay",
		relayIdentityId: "relay-identity",
		deployIdentityId: "writer-identity",
		deployCredentialIdentityId: "reader-identity",
		claimBundleId: "secret-store.ci-vercel.attach-1",
		claimState: "claimed",
		deployOidcSubject:
			"repo:Hobo-Labs@344805935/HoBo@1274791462:environment:hobo-ci-app-credentials",
		...fields,
	});
}

function credentialFreeBindingJson(): string {
	return bindingJson({
		deployProjectId: undefined,
		deployCredentialIdentityId: undefined,
		deployOidcSubject: undefined,
	});
}

describe("deploy credential identity", () => {
	it("rejects the writer identity as the deploy credential reader", () => {
		expect(() =>
			readSecretStoreBinding(
				bindingJson({ deployCredentialIdentityId: "writer-identity" }),
			),
		).toThrow("does not meet its constraints");
	});

	it("rejects the relay identity as the deploy credential reader", () => {
		expect(() =>
			readSecretStoreBinding(
				bindingJson({ deployCredentialIdentityId: "relay-identity" }),
			),
		).toThrow("does not meet its constraints");
	});

	it("accepts a credential-free binding", () => {
		const binding = readSecretStoreBinding(credentialFreeBindingJson());
		expect(binding.claimState).toBe("claimed");
		expect(binding.deployProjectId).toBe("");
		expect(binding.deployCredentialIdentityId).toBe("");
	});

	it("re-serializes a credential-free binding through the strict read once the reader id and subject are recorded", () => {
		const binding = readSecretStoreBinding(credentialFreeBindingJson());
		const rewritten = formatSecretStoreBinding(
			parseSecretStoreBinding(
				create(SecretStoreBindingSchema, {
					...binding,
					deployProjectId: "deploy-project",
					deployCredentialIdentityId: "reader-identity",
					deployOidcSubject:
						"repo:Hobo-Labs@344805935/HoBo@1274791462:environment:hobo-ci-app-credentials",
				}),
			),
		);
		expect(rewritten).toContain("reader-identity");
		expect(readSecretStoreBinding(rewritten).deployCredentialIdentityId).toBe(
			"reader-identity",
		);
	});

	it("refuses half-configured deploy credential shapes", () => {
		for (const fields of [
			{
				deployProjectId: "deploy-project",
				deployCredentialIdentityId: undefined,
				deployOidcSubject: undefined,
			},
			{ deployCredentialIdentityId: undefined },
			{ deployOidcSubject: undefined },
			{ deployProjectId: undefined },
			{ deployProjectId: "relay-project" },
		])
			expect(() => readSecretStoreBinding(bindingJson(fields))).toThrow(
				"does not meet its constraints",
			);
	});
});

describe("the deploy credential's project", () => {
	it("keeps the deploy credential's coordinates apart from the relay's: another project, never the relay's folder", () => {
		const binding = readSecretStoreBinding(bindingJson());
		expect(binding.deployProjectId).not.toBe(binding.projectId);
		expect(binding.secretPath).toBe(RELAY_SECRET_PATH);
		expect(RELAY_SECRET_PATH).not.toBe("/");
	});

	it("rejects a recorded reader without a deploy project, and a deploy project that reuses the relay's", () => {
		expect(() =>
			readSecretStoreBinding(bindingJson({ deployProjectId: undefined })),
		).toThrow("does not meet its constraints");
		expect(() =>
			readSecretStoreBinding(bindingJson({ deployProjectId: "relay-project" })),
		).toThrow("does not meet its constraints");
	});

	it("accepts a credential-free binding without a deploy project", () => {
		expect(
			readSecretStoreBinding(credentialFreeBindingJson()).deployProjectId,
		).toBe("");
	});
});

describe("the recorded deploy subject", () => {
	it("refuses an empty subject on a binding with the modern fields present, claimed or pending, a subject that is not a branch trust, and a wildcard branch or environment subject the trust anchor must never span", () => {
		for (const claimState of ["claimed", "pending"] as const)
			for (const deployOidcSubject of [
				"",
				"repo:Hobo-Labs@344805935/HoBo@1274791462:ref:refs/pull/7/merge",
				"repo:Hobo-Labs@344805935/HoBo@1274791462:ref:refs/tags/v1",
				"repo:Hobo-Labs@*/HoBo@*:ref:refs/heads/main",
				"repo:Hobo-Labs@344805935/HoBo@1274791462:ref:refs/heads/*",
				"repo:Hobo-Labs@344805935/HoBo@1274791462:ref:refs/heads/feature/*",
				"repo:Hobo-Labs@344805935/HoBo@1274791462:environment:production",
			])
				expect(() =>
					readSecretStoreBinding(
						bindingJson({ claimState, deployOidcSubject }),
					),
				).toThrow("does not meet its constraints");
	});

	it("keeps the subject recorded while the claim is still pending, as provision writes it", () => {
		const pending = readSecretStoreBinding(
			bindingJson({ claimState: "pending" }),
		);
		expect(pending.claimState).toBe("pending");
		expect(pending.deployOidcSubject).toBe(
			"repo:Hobo-Labs@344805935/HoBo@1274791462:environment:hobo-ci-app-credentials",
		);
	});

	it("parses a well-formed subject naming another repository, so the recorded subject is the trust anchor and a token that differs from it is named", () => {
		const other = readSecretStoreBinding(
			bindingJson({
				deployOidcSubject:
					"repo:Another-Owner@1/Another-Repo@2:environment:hobo-ci-app-credentials",
			}),
		);
		expect(
			githubSubjectMismatch(
				"repo:Hobo-Labs@344805935/HoBo@1274791462:environment:hobo-ci-app-credentials",
				other.deployOidcSubject,
			),
		).toContain("differs from the subject the deploy identity trusts");
	});
});
