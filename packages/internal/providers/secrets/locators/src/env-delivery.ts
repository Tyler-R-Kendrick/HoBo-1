const SECRET_KEY_RE =
	/^(ConnectionStrings__|DATABASE_URL|REDIS_URL|MONGO_URL|MYSQL_URL|PGPASSWORD|API_KEY|.*_PASSWORD|.*_SECRET|.*_API_KEY)$/i;

const USERINFO_URI_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s]*:[^@/\s]+@/i;

export function isForbiddenSecretEnvKey(key: string): boolean {
	return key.startsWith("ConnectionStrings__") || SECRET_KEY_RE.test(key);
}

export function looksLikeSecretEnvValue(value: string): boolean {
	if (USERINFO_URI_RE.test(value)) return true;
	if (/\{[^}]+\.connectionString\}/.test(value)) return true;
	if (/password=/i.test(value) && /[;:]/.test(value)) return true;
	return false;
}
