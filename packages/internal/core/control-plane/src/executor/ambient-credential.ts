export function isAmbientCredentialKey(name: string): boolean {
	return /(?:^|_)(?:CREDENTIALS?|(?:[A-Z]+_)?KEY(?:_ID)?|TOKEN|SECRET|PASSWORD|PASSPHRASE)(?:_|$)/iu.test(
		name,
	);
}
