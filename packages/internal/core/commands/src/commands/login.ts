import type { YardSession } from "@hobo/deployment-client";
import { createFixtureSession, persistSession } from "@hobo/deployment-client";
import type { CommandModule } from "../shell/registry.js";

export interface LoginCommandDeps {
	readonly session?: YardSession;
	readonly tenant?: string;
	readonly subject?: string;
	readonly persist?: boolean;
}

export function createLoginCommand(deps: LoginCommandDeps = {}): CommandModule {
	return {
		run: async ({ context, flags }) => {
			if ("logout" in flags && flags.logout !== false)
				return {
					ok: false,
					status: "error",
					code: "HOBO_LOGOUT_UNAVAILABLE",
					message: "The fixture login command cannot clear a managed session.",
					remediation: ["Use the installed HoBo CLI to sign out."],
					data: { command: "login" },
				};
			const session =
				deps.session ??
				createFixtureSession({
					...(deps.tenant !== undefined ? { tenant: deps.tenant } : undefined),
					...(deps.subject !== undefined
						? { subject: deps.subject }
						: undefined),
				});

			let sessionFile: string | null = null;
			if (deps.persist !== false) {
				const dir = context.projectDir ?? context.cwd;
				sessionFile = await persistSession(dir, session);
			}

			return {
				ok: true,
				status: "ok",
				code: "HOBO_OK",
				message: `hobo login ok (${session.principal.id} @ ${session.tenant})`,
				data: {
					command: "login",
					tenant: session.tenant,
					principal: session.principal,
					token: session.token,
					issuedAt: session.issuedAt,
					...(sessionFile !== null ? { sessionFile } : undefined),
				},
			};
		},
	};
}
