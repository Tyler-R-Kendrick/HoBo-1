import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	lstatSync,
	openSync,
	realpathSync,
} from "node:fs";
import type { HarnessRunner } from "@hobo/ci-agent/ai-sdk";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { authorizeSession, type SessionRequest } from "@hobo/identity-core";
import { loadHoboProfile, profilePath } from "./hobo-profile.js";
import {
	resolveOidcIssuerConfig,
	verifyProfileToken,
} from "./oidc-device-grant.js";
import { inferenceGrant } from "./operational-session.js";

type Access = Parameters<typeof inferenceGrant>[0];
type Grant = Awaited<ReturnType<typeof inferenceGrant>>;
export type DoctorHost = Pick<Access, "authority" | "use" | "review"> & {
	readonly home: string;
	readonly session: Omit<SessionRequest, "port" | "resource" | "verb">;
	runner(grant: Grant): Promise<HarnessRunner>;
};

const instructions =
	"Do not use tools. Choose the most urgent finding. Return one exact ID from the list and nothing else.";

export function codexDoctorHost(
	input: Omit<DoctorHost, "runner">,
	config: { profile: string; executable: string },
): DoctorHost {
	if (input.use.adapter !== "codex")
		throw new Error("Expected a Codex inference grant.");
	return {
		...input,
		async runner(grant) {
			const { createCodexRunner } = await import("./codex-runner.js");
			return createCodexRunner({ ...config, grant }, instructions);
		},
	};
}

const catalog = {
	"protect-profile":
		"Make profile.json owner-only with hobo doctor --fix, then review credential exposure.",
	"check-host": "Review local hosting readiness and the selected runtime.",
	"check-toolchain": "Review toolchain versions against project pins.",
	"check-identity": "Review the configured identity session.",
	"check-bindings": "Review the binding delivery checks.",
	"check-messaging": "Check the selected messaging provider.",
	ready: "No prioritized findings.",
};
type Finding = keyof typeof catalog;
function snapshot(home: string) {
	const file = profilePath(home);
	const stat = lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return;
	if (
		process.getuid === undefined ||
		stat.uid !== process.getuid() ||
		!stat.isFile() ||
		stat.nlink !== 1 ||
		realpathSync(file) !== file
	)
		throw Error("Unsafe profile");
	const session = loadHoboProfile(home)?.session;
	return { file, stat, session };
}
function protect(
	home: string,
	before: NonNullable<ReturnType<typeof snapshot>>,
) {
	const fd = openSync(
		before.file,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const opened = fstatSync(fd);
		const current = snapshot(home);
		if (
			!current ||
			!constantTimeEqual(current.session?.token, before.session?.token) ||
			opened.ino !== before.stat.ino ||
			opened.dev !== before.stat.dev ||
			opened.ctimeMs !== before.stat.ctimeMs ||
			opened.nlink !== 1 ||
			current.stat.ino !== opened.ino ||
			current.stat.dev !== opened.dev
		)
			throw Error("Changed profile");
		if (!(opened.mode & 0o077)) return "unchanged";
		fchmodSync(fd, opened.mode & 0o700);
		const after = snapshot(home);
		if (
			!after ||
			after.stat.dev !== opened.dev ||
			after.stat.ino !== opened.ino ||
			after.stat.mode & 0o077 ||
			!constantTimeEqual(after.session?.token, before.session?.token)
		)
			throw Error("Profile verification failed");
		return "verified";
	} finally {
		closeSync(fd);
	}
}

async function permitted(host: DoctorHost, verb: "assist" | "fix") {
	const status = await authorizeSession(
		{ ...host.session, port: "doctor", resource: "profile", verb },
		host.authority,
	);
	if (status !== "authorized") throw Error("Doctor access denied");
}
async function priority(host: DoctorHost, findings: Finding[]) {
	const { session, use, review, authority } = host;
	const grant = await inferenceGrant({
		use,
		review,
		authority,
		session: {
			...session,
			port: "inference",
			resource: use.adapter,
			verb: "run",
		},
	});
	const runner = await host.runner(grant);
	await grant.verify(use.account);
	await permitted(host, "assist");
	const signal = AbortSignal.timeout(30000);
	const answer = await Promise.race([
		runner.run({ prompt: `${instructions}\n${findings.join("\n")}`, signal }),
		new Promise<never>((_, reject) =>
			signal.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			}),
		),
	]);
	signal.throwIfAborted();
	await grant.verify(use.account);
	await permitted(host, "assist");
	const selected = findings.find(
		(id) => answer.text.length <= 64 && answer.text.trim() === id,
	);
	if (!selected) throw Error("Unexpected finding");
	return selected;
}

export async function assistDoctor(input: {
	home: string;
	project: string;
	assist: boolean;
	fix: boolean;
	host?: DoctorHost;
	direct?: { env: NodeJS.ProcessEnv; fetch: typeof fetch };
	diagnostics: {
		hosting: string;
		toolchain: boolean;
		identity: boolean;
		bindings: boolean;
		messaging: boolean;
	};
}) {
	const { host, home, assist, fix, diagnostics } = input;
	const profile = snapshot(home);
	if (host) {
		if (host.home !== home || host.session.project !== input.project)
			throw Error("Doctor scope mismatch");
		if (assist) await permitted(host, "assist");
		if (fix) {
			await permitted(host, "fix");
			if (
				!profile?.session ||
				profile.session.tenant !== host.session.tenant ||
				profile.session.principal.id !== host.session.owner ||
				profile.session.principal.kind !== "user"
			)
				throw Error("Invalid owner");
		}
	} else {
		const config = input.direct && resolveOidcIssuerConfig(input.direct.env);
		if (
			assist ||
			!fix ||
			!config ||
			!input.direct ||
			!profile?.session ||
			profile.session.principal.kind !== "user" ||
			!(await verifyProfileToken(config, profile.session, input.direct.fetch))
		)
			throw Error("Verified owner required");
	}
	const findings: Finding[] = [];
	if (profile && profile.stat.mode & 0o077) findings.push("protect-profile");
	if (!["ready", "automatic"].includes(diagnostics.hosting))
		findings.push("check-host");
	if (diagnostics.toolchain) findings.push("check-toolchain");
	if (diagnostics.identity) findings.push("check-identity");
	if (diagnostics.bindings) findings.push("check-bindings");
	if (diagnostics.messaging) findings.push("check-messaging");
	if (!findings.length) findings.push("ready");
	const selected = assist && host ? await priority(host, findings) : undefined;
	if (fix && host) await permitted(host, "fix");
	const repair = fix && profile ? protect(home, profile) : undefined;
	return {
		findings,
		...(selected
			? { priority: selected, recommendation: catalog[selected] }
			: undefined),
		...(repair ? { repair } : undefined),
	};
}
