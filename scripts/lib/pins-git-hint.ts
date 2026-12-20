const NEEDED_A_TERMINAL =
	/Permission denied \((publickey|password)|keyboard-interactive|Host key verification failed|could not read (Username|Password)|Authentication failed/u;

export function terminalHint(stderr: string): string {
	if (!NEEDED_A_TERMINAL.test(stderr)) return "";
	return (
		"\nhint: pins run git without a terminal, so ssh cannot ask for a passphrase, a password or a host key, and git cannot ask for a username or password." +
		" Load the key into ssh-agent (ssh-add), add the host to ~/.ssh/known_hosts (connect once with ssh), or set up a git credential helper." +
		" The repositories in tools/pins/siblings.json are https; ssh is used only when your git config rewrites them (url.<base>.insteadOf)."
	);
}
