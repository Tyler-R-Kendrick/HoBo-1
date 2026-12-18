import { GITHUB_APP_CREDENTIAL_KEYS } from "../../../../apps/ci/dist/index.js";
export const appKeys: readonly string[] = GITHUB_APP_CREDENTIAL_KEYS;
export const accountKey = "HOBO_CI_BOOTSTRAP_ACCOUNT_ID";
export const controlKey = "HOBO_CI_CONTROL_TOKENS_JSON";
export function managed(key: string) {
	return key === controlKey || key === accountKey || appKeys.includes(key);
}
