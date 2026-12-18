import { createTrustedVault, type TrustedVault } from "@hobo-labs/core";

export const PULUMI_STATE_KEY = "HOBO_PULUMI_STATE_PASSPHRASE";
export const CLAIM_ACTION_KEY = "HOBO_CLAIM_ACTION_KEY";

export const ownerKeys: TrustedVault = createTrustedVault();
