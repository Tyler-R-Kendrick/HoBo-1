import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root =
	process.env.AUTHORITY_BINDING_VERIFY_PACKAGE_ROOT ??
	path.resolve("packages/internal/identity/core");
const core = await import(pathToFileURL(path.join(root, "src/index.ts")).href);
const { createInMemoryVault, TokenBroker } = core;
const { FIXTURE_NOW, fixtureIdentityService, issueFixtureSvid, sharedKeyKms } =
	await import(
		pathToFileURL(path.join(root, "test/support/issued-svid.ts")).href
	);
type ActiveSvidRecord = Awaited<ReturnType<typeof issueFixtureSvid>>;

const both = { port: "database", resource: "shop.db", verbs: ["r", "w"] };
const readOnly = { port: "database", resource: "shop.db", verbs: ["r"] };
type Principal =
	| "owner"
	| "otherTenant"
	| "sameTenantOtherSubject"
	| "otherNamespace"
	| "narrowedSuccessor"
	| "renewedPredecessor"
	| "revoked";
const principals: readonly Principal[] = [
	"owner",
	"otherTenant",
	"sameTenantOtherSubject",
	"otherNamespace",
	"narrowedSuccessor",
	"renewedPredecessor",
	"revoked",
];

async function scenario(
	principal: Principal,
	verb: "r" | "w",
	grantRevoked: boolean,
	sourceRetired: boolean,
) {
	const identity = fixtureIdentityService({
		kms: sharedKeyKms(),
		renewalGraceSeconds: 900,
	});
	const issue = (tenant: string, agentName: string, audience = "hobo-broker") =>
		issueFixtureSvid(identity, { tenant, agentName, audience, scope: both });
	const owner = await issue("tenant-a", "deployer");
	const broker = new TokenBroker({
		vault: createInMemoryVault({
			reference: "tokenref://vault/model",
			rootSecret: "fixture-model-root-DO-NOT-SHIP",
		}),
		identity,
		audience: "provider-sts",
	});
	const granted = broker.grantForDeploy({
		svid: owner,
		scope: { port: "database", resource: "shop.db", action: verb },
		deployId: "deploy-1",
		now: FIXTURE_NOW,
	});
	assert.equal(granted.status, "granted");
	if (granted.status !== "granted") return;
	const rotate = async (requested: typeof both) => {
		const rotated = await identity.rotateSvidWithScope({
			identityId: owner.identityId,
			requestedScope: requested,
			now: FIXTURE_NOW,
		});
		assert.equal(rotated.status, "rotated");
		if (rotated.status !== "rotated") throw new Error("rotation refused");
		return rotated.svid;
	};
	let caller: ActiveSvidRecord;
	switch (principal) {
		case "owner":
			caller = owner;
			break;
		case "otherTenant":
			caller = await issue("tenant-b", "deployer");
			break;
		case "sameTenantOtherSubject":
			caller = await issue("tenant-a", "auditor");
			break;
		case "otherNamespace":
			caller = await issueFixtureSvid(identity, {
				tenant: "tenant-a",
				agentName: "deployer",
				audience: "hobo-gateway",
				scope: both,
				runId: "run-other-namespace",
			});
			break;
		case "narrowedSuccessor":
			caller = await rotate(readOnly);
			break;
		case "renewedPredecessor":
			await rotate(both);
			caller = owner;
			break;
		case "revoked":
			caller = await issueFixtureSvid(identity, {
				tenant: "tenant-a",
				agentName: "deployer",
				audience: "hobo-broker",
				scope: both,
				runId: "run-revoked",
			});
			identity.revokeSvid({
				identityId: caller.identityId,
				reason: "role-removed",
				now: FIXTURE_NOW,
			});
			break;
	}
	if (grantRevoked) {
		broker.revokeToken({
			grantId: granted.grant.grantId,
			reason: "operator",
			now: FIXTURE_NOW,
		});
	}
	if (sourceRetired && principal !== "narrowedSuccessor") {
		identity.revokeSvid({
			identityId: owner.identityId,
			reason: "role-removed",
			now: FIXTURE_NOW,
		});
	}
	const sourceUsable =
		!sourceRetired && principal !== "narrowedSuccessor";
	const callerUsable = principal !== "revoked";
	const sameBinding = [
		"owner",
		"narrowedSuccessor",
		"renewedPredecessor",
		"revoked",
	].includes(principal);
	const roleAllows = principal !== "narrowedSuccessor" || verb === "r";
	const expected =
		!grantRevoked && sourceUsable && callerUsable && sameBinding && roleAllows;
	const used = broker.useToken({
		grant: granted.grant,
		principal: caller,
		now: FIXTURE_NOW,
	});
	assert.equal(
		used.status,
		expected ? "used" : "denied",
		`${principal} ${verb} grantRevoked=${grantRevoked} sourceRetired=${sourceRetired}`,
	);
}

let cases = 0;
for (const principal of principals)
	for (const verb of ["r", "w"] as const)
		for (const grantRevoked of [false, true])
			for (const sourceRetired of [false, true]) {
				await scenario(principal, verb, grantRevoked, sourceRetired);
				cases += 1;
			}
process.stdout.write(`authority binding: ${cases} implementation traces\n`);
