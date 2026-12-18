import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelCheck } from "../../../../scripts/lib/model-check.mts";

const scratch = mkdtempSync(join(tmpdir(), "hobo-authority-model-"));
const name = "AuthorityBinding";
const read = (extension: string) =>
	readFileSync(
		new URL(`../models/${name}.${extension}`, import.meta.url),
		"utf8",
	);
const source = read("tla");
const config = read("cfg");
const check = createModelCheck(scratch, name);

function mutate(label: string, invariant: string, before: string, after: string) {
	assert.equal(source.split(before).length, 2, label);
	check(label, source.replace(before, after), config, invariant);
}

function witness(unreachable: string) {
	check(
		`Witness${unreachable}`,
		source,
		`${config}\nINVARIANT ${unreachable}\n`,
		unreachable,
	);
}

try {
	mutate(
		"DropSubjectBinding",
		"NoCrossTenantUse",
		"/\\ svid[p].sub = svid[src].sub",
		"/\\ TRUE",
	);
	mutate(
		"WidenOnRotation",
		"ScopeNeverWidens",
		"/\\ sc \\subseteq svid[i].scope /\\ sc # {}",
		"/\\ sc # {}",
	);
	mutate(
		"GrantBeyondSvid",
		"ScopeNeverWidens",
		"/\\ Usable(i) /\\ v \\in svid[i].scope",
		"/\\ Usable(i)",
	);
	mutate(
		"IgnoreCurrentRole",
		"ScopeNeverWidens",
		"/\\ grant[g].verb \\in svid[p].scope\n",
		"/\\ TRUE\n",
	);
	mutate(
		"UseRevokedGrant",
		"RevocationEffective",
		'IN\n             /\\ grant[g].st = "live"',
		"IN\n             /\\ grant[g].st # \"none\"",
	);
	mutate(
		"UseRetiredSource",
		"RevocationEffective",
		"/\\ Usable(src)\n",
		"/\\ TRUE\n",
	);
	mutate(
		"UseRetiredPrincipal",
		"RevocationEffective",
		"/\\ Usable(p)\n             /\\ svid[p].sub",
		"/\\ TRUE\n             /\\ svid[p].sub",
	);
	mutate(
		"KeepPredecessorOnRoleChange",
		"RoleChangeRetires",
		'THEN "renewed" ELSE "retired"',
		'THEN "renewed" ELSE "renewed"',
	);
	mutate(
		"RotateRenewedPredecessor",
		"SingleSuccessor",
		'Rotate(i, sc) == /\\ svid[i].st = "live"',
		"Rotate(i, sc) == /\\ Usable(i)",
	);
	witness("NoCrossTenantAttempt");
	witness("NoRoleChange");
	witness("NoUseAfterRenewal");
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
