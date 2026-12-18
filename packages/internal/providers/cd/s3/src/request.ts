import type { AwsCredentials } from "@hobo/aws-sigv4";

export function rfc3986(value: string): string {
	return encodeURIComponent(value).replace(
		/[!'()*]/g,
		(character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
	);
}

export function credentialsFrom(
	resolved: Readonly<Record<string, string>>,
): AwsCredentials | undefined {
	const accessKeyId = resolved.accessKeyId ?? resolved.AWS_ACCESS_KEY_ID;
	const secretAccessKey =
		resolved.secretAccessKey ?? resolved.AWS_SECRET_ACCESS_KEY;
	const sessionToken = resolved.sessionToken ?? resolved.AWS_SESSION_TOKEN;
	if (!accessKeyId || !secretAccessKey) return undefined;
	return sessionToken
		? { accessKeyId, secretAccessKey, sessionToken }
		: { accessKeyId, secretAccessKey };
}
