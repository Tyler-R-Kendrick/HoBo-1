// Coordinate parsing at the verifier boundary. A coordinate is attacker-
// influenced text (it arrives in a manifest), so parsing is total: anything
// that is not a well-formed purl, OCI digest reference or https base URL is
// undefined, and every URL the verifier will fetch is https without userinfo.

export type Purl = Readonly<{
	type: string;
	namespace: string;
	name: string;
	version: string;
	qualifiers: Readonly<Record<string, string>>;
}>;

function decode(value: string): string | undefined {
	try {
		return decodeURIComponent(value);
	} catch {
		return undefined;
	}
}

/** Package URL (purl spec). */
export function parsePurl(value: string): Purl | undefined {
	if (!value.startsWith("pkg:") || /\s/.test(value)) return undefined;
	let rest = value.slice("pkg:".length).replace(/^\/+/, "");
	const hash = rest.indexOf("#");
	if (hash >= 0) rest = rest.slice(0, hash);
	const qualifiers: Record<string, string> = {};
	const question = rest.indexOf("?");
	if (question >= 0) {
		for (const pair of rest.slice(question + 1).split("&")) {
			const at = pair.indexOf("=");
			if (at <= 0) return undefined;
			const decoded = decode(pair.slice(at + 1));
			if (decoded === undefined) return undefined;
			qualifiers[pair.slice(0, at).toLowerCase()] = decoded;
		}
		rest = rest.slice(0, question);
	}
	let version = "";
	const lastSlash = rest.lastIndexOf("/");
	const lastAt = rest.lastIndexOf("@");
	if (lastAt > lastSlash) {
		const decoded = decode(rest.slice(lastAt + 1));
		if (decoded === undefined) return undefined;
		version = decoded;
		rest = rest.slice(0, lastAt);
	}
	const segments = rest.split("/").filter((segment) => segment !== "");
	const type = segments.shift()?.toLowerCase() ?? "";
	const rawName = segments.pop();
	if (!/^[a-z][a-z0-9.+-]*$/.test(type) || rawName === undefined)
		return undefined;
	const name = decode(rawName);
	const namespaceParts = segments.map(decode);
	if (
		name === undefined ||
		name === "" ||
		namespaceParts.some((part) => part === undefined)
	)
		return undefined;
	return {
		type,
		namespace: namespaceParts.join("/"),
		name,
		version,
		qualifiers,
	};
}

/** An https base URL with no userinfo, query or fragment; trailing slashes removed. */
export function httpsBase(value: string): string | undefined {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" || url.username !== "" || url.password !== "")
		return undefined;
	if (url.search !== "" || url.hash !== "") return undefined;
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** True when an absolute URL is https, carries no userinfo, and is on `host`. */
export function sameHttpsHost(value: string, host: string): boolean {
	try {
		const url = new URL(value);
		return (
			url.protocol === "https:" &&
			url.username === "" &&
			url.password === "" &&
			url.host === host
		);
	} catch {
		return false;
	}
}
