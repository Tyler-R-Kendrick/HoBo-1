import {
	create,
	fromJsonString,
	type JsonValue,
	toJsonString,
} from "@bufbuild/protobuf";
import type { SecretStoreKind } from "@hobo/identity-secret-store-claim";
import { secretStoreError } from "@hobo/identity-secret-store-claim";
import {
	type SecretStoreBinding,
	SecretStoreBindingSchema,
} from "./_generated/claim_adapter_pb.js";
import { parseBindingKind } from "./defaults.js";

// public-contract: the owner-store entry that holds the binding; HoBo never commits it.
export const SECRET_STORE_BINDING_ENTRY = "HOBO_CI_SECRET_STORE_BINDING";
// public-contract: where HoBo bundles the binding inside a deployment it builds, relative to the project; never committed.
export const BUNDLED_SECRET_STORE_BINDING_FILE =
	"deploy/secret-store.binding.json";
// public-contract: the relay's folder path in its project (the layout `provision` creates).
export const RELAY_SECRET_PATH = "/hobo-ci-relay";

export type ParsedSecretStoreBinding = Readonly<
	Omit<SecretStoreBinding, "kind" | "claimState" | "$typeName" | "$unknown"> & {
		kind: SecretStoreKind;
		claimState: "pending" | "claimed";
	}
>;

const ENDPOINT = /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[A-Za-z0-9._~/-]*)?$/u;
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/u;
const ID = /^[A-Za-z0-9_-]{1,64}$/u;
const DEPLOY_SUBJECT =
	/^repo:[A-Za-z0-9-]{1,39}(@\d{1,20})?\/[A-Za-z0-9._-]{1,100}(@\d{1,20})?:(?:ref:refs\/heads\/[A-Za-z0-9._/-]{1,200}|environment:(?:hobo-ci-deploy|hobo-ci-app-credentials))$/u;
const DEPLOY_ENVIRONMENT_SUBJECT = /:environment:hobo-ci-app-credentials$/u;

function claimStateOf(
	record: SecretStoreBinding,
): "pending" | "claimed" | undefined {
	return record.claimState === "pending" || record.claimState === "claimed"
		? record.claimState
		: undefined;
}

function bindingMeetsConstraints(
	record: SecretStoreBinding,
	options: { readonly allowLoopback?: boolean },
): boolean {
	const deployCredentialIdentityId = record.deployCredentialIdentityId ?? "";
	const readerUnrecorded = deployCredentialIdentityId === "";
	const validSubject =
		DEPLOY_SUBJECT.test(record.deployOidcSubject) &&
		DEPLOY_ENVIRONMENT_SUBJECT.test(record.deployOidcSubject);
	const validDeploy =
		ID.test(record.deployProjectId) &&
		record.deployProjectId !== record.projectId &&
		ID.test(deployCredentialIdentityId) &&
		deployCredentialIdentityId !== record.relayIdentityId &&
		deployCredentialIdentityId !== record.deployIdentityId &&
		validSubject;
	const validWithoutDeploy =
		readerUnrecorded &&
		record.deployProjectId === "" &&
		(record.deployOidcSubject === "" || validSubject);
	return (
		(ENDPOINT.test(record.endpoint) ||
			(options.allowLoopback === true && LOOPBACK.test(record.endpoint))) &&
		ID.test(record.projectId) &&
		/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(record.environment) &&
		/^\/([A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*)?$/u.test(record.secretPath) &&
		ID.test(record.relayIdentityId) &&
		ID.test(record.deployIdentityId) &&
		record.relayIdentityId !== record.deployIdentityId &&
		(record.vercelTeamId === "" ||
			/^team_[A-Za-z0-9]{1,64}$/u.test(record.vercelTeamId)) &&
		/^[a-z0-9][a-z0-9:._-]{0,127}$/u.test(record.claimBundleId) &&
		(validDeploy || validWithoutDeploy)
	);
}

function bindingFields(
	record: SecretStoreBinding,
	kind: SecretStoreKind,
	claimState: "pending" | "claimed",
): ParsedSecretStoreBinding {
	return Object.freeze({
		kind,
		endpoint: record.endpoint,
		projectId: record.projectId,
		deployProjectId: record.deployProjectId,
		environment: record.environment,
		secretPath: record.secretPath,
		relayIdentityId: record.relayIdentityId,
		deployIdentityId: record.deployIdentityId,
		deployCredentialIdentityId: record.deployCredentialIdentityId ?? "",
		vercelTeamId: record.vercelTeamId,
		claimBundleId: record.claimBundleId,
		claimState,
		deployOidcSubject: record.deployOidcSubject,
	});
}

export function parseSecretStoreBinding(
	record: SecretStoreBinding,
	options: { readonly allowLoopback?: boolean } = {},
): ParsedSecretStoreBinding {
	const kind = parseBindingKind(record.kind);
	const claimState = claimStateOf(record);
	if (claimState === undefined || !bindingMeetsConstraints(record, options))
		return secretStoreError(
			"SECRET_STORE_INVALID",
			"the secret store binding does not meet its constraints (coordinates only; either no deploy credential, or a deploy project of its own other than the relay's, a deploy credential identity distinct from the relay and writer identities, and the writer's protected-environment deploy subject)",
		);
	return bindingFields(record, kind, claimState);
}

export function readSecretStoreBinding(
	text: string,
	options: { readonly allowLoopback?: boolean } = {},
): ParsedSecretStoreBinding {
	let record: SecretStoreBinding;
	try {
		record = fromJsonString(SecretStoreBindingSchema, text);
	} catch {
		return secretStoreError(
			"SECRET_STORE_INVALID",
			"the secret store binding is not a SecretStoreBinding record",
		);
	}
	return parseSecretStoreBinding(record, options);
}

export function formatSecretStoreBinding(
	binding: ParsedSecretStoreBinding,
): string {
	const record = create(SecretStoreBindingSchema, binding);
	const json: JsonValue = JSON.parse(
		toJsonString(SecretStoreBindingSchema, record),
	);
	return `${JSON.stringify(json, null, "\t")}\n`;
}
