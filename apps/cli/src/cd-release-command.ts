import {
	parseReadRequest,
	parseReleaseActionRequest,
	type ReleaseActionRequest,
	type ReleaseActionVerb,
} from "@hobo/cd-core/service";
import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";

export const CD_RELEASE_HELP = `HoBo CD • completed releases

  hobo cd releases list [--app NAME] [--limit 1..200] [--cursor TOKEN]
  hobo cd releases show RELEASE_ID
  hobo cd plans show PLAN_ID
  hobo cd operations show OPERATION_ID [--wait SECONDS]
  hobo cd inspect-source --app NAME --subject SOURCE [--subscription NAME]
  hobo cd inspect-expo --project PROJECT_ID --channel NAME --group GROUP_ID
  hobo cd adopt --app NAME --subject SOURCE --candidate-id DIGEST
  hobo cd propose --app NAME --subject RELEASE_ID --target-id DIGEST
  hobo cd approve|reject|execute|pause|resume|retry|recover --app NAME --subject ID --plan-digest DIGEST
  hobo cd resolve-uncertain --app NAME --subject OPERATION_ID --plan-digest DIGEST --evidence-digest DIGEST --outcome accepted|absent

For a read-only proposal preview, use --preview --expected-version N --reason TEXT.
Review the returned plan and pass its exact idempotency key when submitting.
Every write requires --expected-version N --reason TEXT --idempotency-key KEY --reviewed.
Inspect an enrolled source by name. The subscription defaults to the same name.
Use plans show before writing to review reasons, target and generation.
Use the release ID as the subject for proposal, independent approval, execution and recovery.
Use the same key and exact arguments to retrieve an interrupted request's receipt.
Accepted work is pending observation. Follow its ID with operations show.
--wait polls reads for 1 to 300 seconds and stops on uncertainty or a blocked rollout.
Use --json or --format json for machine output. Default is --format text.
Aliases include cd actions VERB, plans preview, --subject-id and --expected-generation.
Connect owner://HOBO_CD_OPERATOR_SESSION with a trusted HTTPS origin and token.
Expo inspection checks an independent signed snapshot and both platforms using
owner://HOBO_CD_EXPO_INSPECTION and owner://HOBO_CD_EXPO_READER. It never
changes a channel or certifies a live branch head.
`;

const fields = {
	"inspect-source": ["subscription"],
	adopt: ["candidate-id"],
	propose: ["target-id"],
	approve: ["plan-digest"],
	reject: ["plan-digest"],
	execute: ["plan-digest"],
	pause: ["plan-digest"],
	resume: ["plan-digest"],
	retry: ["plan-digest"],
	recover: ["plan-digest"],
	"resolve-uncertain": ["plan-digest", "evidence-digest", "outcome"],
} satisfies Record<ReleaseActionVerb, readonly string[]>;
function verb(value: string): value is ReleaseActionVerb {
	return Object.hasOwn(fields, value);
}
export function isCdReleaseCommand(value: string | undefined) {
	return Boolean(
		value &&
			(verb(value) ||
				["actions", "releases", "plans", "operations", "inspect-expo"].includes(
					value,
				)),
	);
}
export type CdReleaseCommand =
	| Readonly<{
			kind: "action";
			request: ReleaseActionRequest;
			json: boolean;
			preview?: true;
	  }>
	| Readonly<{
			kind: "read";
			path: string;
			json: boolean;
			waitSeconds?: number;
	  }>
	| Readonly<{ kind: "help"; text: string; json: boolean }>
	| Readonly<{ kind: "invalid"; json: boolean }>;

function argumentFlags(args: readonly string[], allowed: readonly string[]) {
	const values = new Map<string, string>();
	const accepted = new Set(["format", ...allowed]);
	for (let i = 0; i < args.length; i++) {
		const raw = args[i];
		if (!raw?.startsWith("--")) return;
		const name = raw.slice(2);
		const key =
			name === "subject-id"
				? "subject"
				: name === "expected-generation"
					? "expected-version"
					: name === "json"
						? "format"
						: name;
		if (!accepted.has(key) || values.has(key)) return;
		const value =
			name === "json"
				? "json"
				: name === "reviewed" || name === "preview"
					? "yes"
					: args[++i];
		if (
			!value ||
			value.startsWith("--") ||
			value.length > 512 ||
			containsProviderCredential(value) ||
			EMBEDDED_ACCESS_CREDENTIAL.test(value)
		)
			return;
		if (key === "format" && value !== "json" && value !== "text") return;
		values.set(key, value);
	}
	return values;
}
function readPath(
	group: string,
	action: string | undefined,
	args: readonly string[],
) {
	const list = action === "list" && group === "releases";
	if (
		!list &&
		action !== "show" &&
		!(group === "plans" && action === "preview")
	)
		return;
	const flags = argumentFlags(
		list ? args : args.slice(1),
		list ? ["app", "limit", "cursor"] : group === "operations" ? ["wait"] : [],
	);
	if (!flags) return;
	const wait = flags.get("wait");
	if (wait && (!/^[1-9][0-9]{0,2}$/u.test(wait) || Number(wait) > 300)) return;
	flags.delete("wait");
	const query = new URLSearchParams();
	for (const [key, value] of flags) if (key !== "format") query.set(key, value);
	const id = args[0];
	if (!list && !id?.match(/^sha256:[0-9a-f]{64}$/u)) return;
	const cursor = flags.get("cursor");
	if (cursor && !/^[0-9]+\.sha256:[0-9a-f]{64}\.[A-Za-z0-9_-]+$/u.test(cursor))
		return;
	const path = `/v1/cd/${group}${list ? "" : `/${id}`}${query.size ? `?${query}` : ""}`;
	const parsed = parseReadRequest({
		path,
		method: "GET",
		headers: {},
		body: new Uint8Array(),
	});
	return parsed.ok && parsed.value.kind === "read"
		? { path, ...(wait && { waitSeconds: Number(wait) }) }
		: undefined;
}

export function parseExpoInspection(argv: readonly string[]) {
	const flags = argumentFlags(argv, ["project", "channel", "group"]);
	const project = flags?.get("project"),
		channel = flags?.get("channel"),
		group = flags?.get("group");
	if (project && channel && group)
		return { project, channel, group, json: flags?.get("format") === "json" };
}

export function parseCdReleaseArguments(
	argv: readonly string[],
	allowPreview = false,
): CdReleaseCommand | undefined {
	const [group, ...rest] = argv;
	if (!group || !isCdReleaseCommand(group)) return;
	const json =
		argv.includes("--json") ||
		argv.some((flag, i) => flag === "--format" && argv[i + 1] === "json");
	const invalid = { kind: "invalid", json } as const;
	const alias = group === "actions";
	const command = alias ? rest[0] : group;
	if (
		(rest.length === 1 && rest[0] === "--help") ||
		(rest.length === 2 &&
			rest[1] === "--help" &&
			(alias
				? verb(command ?? "")
				: ["show", "list", "preview"].includes(rest[0] ?? "")))
	)
		return { kind: "help", text: CD_RELEASE_HELP, json };
	if (!command) return invalid;
	if (!alias && !verb(group)) {
		const read = readPath(group, rest[0], rest.slice(1));
		return read ? { kind: "read", ...read, json } : invalid;
	}
	if (!verb(command)) return invalid;
	const write = command !== "inspect-source";
	const required = ["app", "subject", ...fields[command]];
	const preview =
		allowPreview && command === "propose" && rest.includes("--preview");
	if (write)
		required.push(
			"expected-version",
			"reason",
			...(preview ? ["preview"] : ["idempotency-key", "reviewed"]),
		);
	const flags = argumentFlags(alias ? rest.slice(1) : rest, required);
	if (flags && !write && !flags.has("subscription"))
		flags.set("subscription", flags.get("subject") ?? "");
	if (!flags || required.some((key) => !flags.has(key))) return invalid;
	const params = Object.fromEntries(
		fields[command].map((key) => [
			key.replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase()),
			flags.get(key) ?? "",
		]),
	);
	const expected = flags.get("expected-version") ?? "";
	if (write && !/^(?:0|[1-9][0-9]{0,15})$/u.test(expected)) return invalid;
	const request = parseReleaseActionRequest({
		v: 1,
		app: flags.get("app") ?? "",
		verb: command,
		subjectId: flags.get("subject") ?? "",
		params,
		...(write
			? {
					reason: flags.get("reason") ?? "",
					expectedVersion: Number(expected),
					idempotencyKey: preview
						? "preview"
						: (flags.get("idempotency-key") ?? ""),
				}
			: undefined),
	});
	return request
		? {
				kind: "action",
				request,
				json,
				...(preview ? { preview: true as const } : undefined),
			}
		: invalid;
}
