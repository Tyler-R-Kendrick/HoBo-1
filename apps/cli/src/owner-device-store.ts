import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
	deriveOwnerSignInCacheKey,
	KEPT_STORE_SIGN_INS,
	ONE_PASSWORD_SERVICE_ACCOUNT_REUSE_MS,
	type OwnerSignInCache,
	type OwnerSignInEntries,
	ownerSignInCache,
	scopeForOwnerProject,
} from "@hobo/ci";
import type { TrustedVault } from "@hobo-labs/core";
import { OwnerDeviceFailure } from "./owner-device-failure.js";
import { ownerWriteGuard } from "./owner-write-guard.js";

export type DeviceStorePolicy = "ephemeral" | "remember" | "reuse-only";

function selected<T>(cwd: string, use: (cache: OwnerSignInCache) => T) {
	const project = realpathSync(cwd);
	const scope = scopeForOwnerProject("ci", project);
	const guard = ownerWriteGuard(scope, project);
	const { generation } = guard.currentSelection();
	const snapshot = guard.currentPreparationSnapshot(generation);
	const sealingKey = deriveOwnerSignInCacheKey(scope);
	try {
		const assertSelected = () => {
			const current = guard.currentPreparationSnapshot(generation);
			if (
				realpathSync(cwd) !== project ||
				current.settingsRevision !== snapshot.settingsRevision ||
				current.operationRevision !== snapshot.operationRevision
			)
				throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_CHANGED");
		};
		const cache = ownerSignInCache({
			scope: `owner-device:${scope}`,
			sealingKey,
		});
		assertSelected();
		const result = use(cache);
		assertSelected();
		return result;
	} finally {
		sealingKey.fill(0);
	}
}

export function saveDeviceStore(
	cwd: string,
	settings: Readonly<Record<string, string>>,
	vault: TrustedVault,
) {
	return selected(cwd, (cache) => {
		const entries: { -readonly [Name in keyof OwnerSignInEntries]?: string } =
			{};
		for (const name of KEPT_STORE_SIGN_INS) {
			if (
				settings.HOBO_SECRET_STORE === "bitwarden" &&
				(settings.BITWARDEN_STORAGE === "vault"
					? name === "BWS_ACCESS_TOKEN"
					: name !== "BWS_ACCESS_TOKEN")
			)
				continue;
			const value = vault.reveal(name);
			if (value) entries[name] = value;
		}
		cache.sealSelection(entries, settings);
		const verified = cache.unsealSelection({ strict: true });
		if (
			!verified ||
			!isDeepStrictEqual(settings, verified.settings) ||
			!isDeepStrictEqual(entries, verified.entries)
		)
			throw new OwnerDeviceFailure("HOBO_OWNER_PERSISTENCE_FAILED");
	});
}
function checkedSelection(cache: OwnerSignInCache) {
	const saved = cache.unsealSelection({ strict: true });
	if (
		saved?.settings.HOBO_SECRET_STORE === "1password" &&
		!saved.settings.OP_CONNECT_HOST
	) {
		const expiry = Date.parse(
			saved.settings.OP_SERVICE_ACCOUNT_EXPIRES_AT ?? "",
		);
		const now = Date.now();
		if (
			!Number.isFinite(expiry) ||
			expiry <= now ||
			expiry > now + ONE_PASSWORD_SERVICE_ACCOUNT_REUSE_MS
		)
			throw new OwnerDeviceFailure("HOBO_OWNER_SESSION_EXPIRED");
	}
	return saved;
}
export function restoreDeviceStore(cwd: string, vault: TrustedVault) {
	const saved = selected(cwd, checkedSelection);
	if (!saved) return;
	for (const name of KEPT_STORE_SIGN_INS) {
		const value = saved.entries[name];
		if (value) vault.put(name, value);
	}
	return saved.settings;
}
export function forgetDeviceStore(cwd: string) {
	selected(cwd, (cache) => cache.clear());
}
export function hasDeviceStore(cwd: string) {
	return !!selected(cwd, checkedSelection);
}
