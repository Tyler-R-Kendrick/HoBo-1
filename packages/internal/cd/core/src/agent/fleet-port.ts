import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { fromBinary } from "@bufbuild/protobuf";
import type { JsonObject, TenantId } from "@hobo/core";
import {
	type EnrollmentAuthority,
	type FleetFailure,
	type FleetId,
	KeyAlgorithm,
	MEMBER_RECORD_CONTEXT,
	type MemberId,
	MemberRecordSchema,
	MemberState,
	type Outcome,
	type PublicJwk,
	parseKeyId,
	type SignedEnvelope,
	type Signer,
	type VerifiedToken,
} from "@hobo/fleet-core";
import { createFleetClient } from "@hobo/fleet-core/client";
import { memberIdFromJwk } from "@hobo/fleet-core/keys";
import type { DeliveryFleet } from "../ports.js";

const MEMBERS = "/v1/fleet/members";

function memberActiveRefusal(
	record: Readonly<{ memberId: string; state: MemberState }>,
): Outcome<true> | undefined {
	switch (record.state) {
		case MemberState.ACTIVE:
			return undefined;
		case MemberState.PENDING:
			return {
				ok: false,
				error: {
					code: "approval-pending",
					message: `${record.memberId} is pending`,
				},
			};
		case MemberState.SUSPENDED:
			return {
				ok: false,
				error: {
					code: "member-suspended",
					message: `${record.memberId} is suspended`,
				},
			};
		case MemberState.LOCKED:
			return {
				ok: false,
				error: {
					code: "member-locked",
					message: `${record.memberId} is locked`,
				},
			};
		case MemberState.REVOKED:
			return {
				ok: false,
				error: {
					code: "member-revoked",
					message: `${record.memberId} is revoked`,
				},
			};
		default:
			return {
				ok: false,
				error: {
					code: "forbidden",
					message: `${record.memberId} is not active`,
				},
			};
	}
}

function unknownMember(memberId: MemberId): Outcome<true> {
	const error: FleetFailure = {
		code: "member-unknown",
		message: `no member ${memberId}`,
	};
	return { ok: false, error };
}

async function assertMemberActiveFromEnvelope(
	read: Outcome<SignedEnvelope>,
	memberId: MemberId,
): Promise<Outcome<true>> {
	if (!read.ok) return read;
	const envelope = read.value;
	if (envelope.context !== MEMBER_RECORD_CONTEXT)
		return unknownMember(memberId);
	try {
		const record = fromBinary(MemberRecordSchema, envelope.payload);
		if (record.memberId !== memberId) return unknownMember(memberId);
		const refusal = memberActiveRefusal(record);
		return refusal ?? { ok: true, value: true };
	} catch {
		return unknownMember(memberId);
	}
}

export function remoteDeliveryFleet(
	options: Readonly<{
		tenant: TenantId;
		fleet: FleetId;
		origin: string;
		fetch: typeof fetch;
		auth: Readonly<{
			token(): Promise<string>;
			signer: Signer;
			publicJwk: PublicJwk;
		}>;
		authenticate: EnrollmentAuthority["authenticate"];
	}>,
): DeliveryFleet {
	const station = createFleetClient({
		origin: options.origin,
		fetch: options.fetch,
		auth: options.auth,
	});
	return Object.freeze({
		tenant: options.tenant,
		fleet: options.fleet,
		origin: options.origin,
		station,
		forward(dpopProof: string) {
			const forwarding: typeof fetch = (input, init) => {
				const headers = new Headers(init?.headers);
				headers.set("dpop", dpopProof);
				return options.fetch(input, { ...init, headers });
			};
			return createFleetClient({
				origin: options.origin,
				fetch: forwarding,
				auth: undefined,
			});
		},
		authenticate: options.authenticate,
		assertMemberActive: async (memberId) =>
			assertMemberActiveFromEnvelope(
				await station.getMember({ memberId }),
				memberId,
			),
	});
}

export function inProcessDeliveryFleet(
	options: Readonly<{
		authority: EnrollmentAuthority;
		tenant: TenantId;
		fleet: FleetId;
		origin: string;
		station: VerifiedToken;
	}>,
): DeliveryFleet {
	const { authority, station } = options;
	return Object.freeze({
		tenant: options.tenant,
		fleet: options.fleet,
		origin: options.origin,
		station: {
			issueToken: (request) => authority.issueToken(request, station),
			approveKey: (request) => authority.approveKey(request, station),
			accept: (request) => authority.accept(request, station),
			revoke: (request) => authority.revoke(request, station),
		},
		forward(dpopProof: string) {
			return {
				enroll: (request) => authority.enroll(request, undefined),
				async credentials(request) {
					const caller = await authority.authenticate({
						method: "POST",
						url: `${options.origin}${MEMBERS}/${encodeURIComponent(request.memberId)}/credentials`,
						authorization: "",
						dpop: dpopProof,
					});
					if (!caller.ok) return caller;
					return authority.credentials(request, caller.value);
				},
			};
		},
		authenticate: (request) => authority.authenticate(request),
		assertMemberActive: async (memberId) => {
			const read = await authority.getMember({ memberId }, station);
			return assertMemberActiveFromEnvelope(read, memberId);
		},
	});
}

export type AgentKey = Readonly<{ signer: Signer; publicJwk: PublicJwk }>;

export function agentKeyFromJwk(privateJwk: JsonObject): AgentKey {
	const privateKey: KeyObject = createPrivateKey({
		key: privateJwk,
		format: "jwk",
	});
	const algorithm =
		privateKey.asymmetricKeyType === "ec"
			? KeyAlgorithm.ES256
			: privateKey.asymmetricKeyType === "ed25519"
				? KeyAlgorithm.EDDSA
				: undefined;
	if (algorithm === undefined)
		throw new Error("an agent key is an EC P-256 or an Ed25519 JWK");
	const exported = privateKey.export({ format: "jwk" });
	const publicJwk: PublicJwk =
		algorithm === KeyAlgorithm.ES256
			? {
					kty: "EC",
					crv: "P-256",
					x: String(exported.x),
					y: String(exported.y),
				}
			: { kty: "OKP", crv: "Ed25519", x: String(exported.x) };
	const signer: Signer = Object.freeze({
		keyId: parseKeyId(`${memberIdFromJwk(publicJwk)}#identity`),
		algorithm,
		async sign(bytes: Uint8Array): Promise<Uint8Array> {
			return new Uint8Array(
				algorithm === KeyAlgorithm.ES256
					? sign("sha256", bytes, {
							key: privateKey,
							dsaEncoding: "ieee-p1363",
						})
					: sign(null, bytes, privateKey),
			);
		},
	});
	return Object.freeze({ signer, publicJwk });
}
