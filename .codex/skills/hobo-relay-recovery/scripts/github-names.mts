export const accountPattern =
	/^(?!.*--)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[A-Za-z0-9])?$/;
export const repositoryPattern =
	/^(?!\.\.?$)(?!.*\.git$)[a-zA-Z0-9_.-]{1,100}$/i;
export const slugPattern = /^[a-zA-Z0-9-]{1,100}$/;
export const appPath =
	/^(?:(?:https:\/\/github\.com)?\/apps\/)?([a-zA-Z0-9-]{1,100})(?:\/installations\/new)?\/?$/i;
