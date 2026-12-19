import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
	createEvidenceScheduler as CreateEvidenceSchedulerFn,
	EvidenceScheduler,
	RelayConnection,
} from "@hobo/ci-agent/relay";
import { verifyIngressForward } from "@hobo/ci-gh-actions";
import type { GithubTransport } from "@hobo/ci-gh-actions/cli-serve";
import { z } from "zod";

type Schedules = Parameters<typeof CreateEvidenceSchedulerFn>[0]["schedules"];
const roles = ["review", "stewardship", "analytics", "issues"] as const;
type Role = (typeof roles)[number];

export interface CiEngineeringSchedules {
	readonly mode?: "dry-run" | "execute";
	readonly queueEnabled: (connection: RelayConnection) => boolean;
	readonly authorize: (
		role: Role | "queue",
		connection: RelayConnection,
	) => boolean;
	readonly schedules: Schedules;
	readonly events?: {
		readonly ownActorId: number;
		readonly subscribe: (
			receive: EvidenceScheduler["receive"],
			signal: AbortSignal,
		) => void | Promise<void>;
	};
}

export async function prepareCiEngineering(input: {
	repository: string;
	installationId: number | undefined;
	directory: string;
	github: GithubTransport;
	webhookSecret: string;
	host: CiEngineeringSchedules;
	report: (message: string) => void;
}) {
	const { repository, installationId, host } = input;
	if (
		!installationId ||
		!Number.isSafeInteger(installationId) ||
		installationId < 1
	)
		throw new Error("CI engineering requires --installation-id.");
	const target = Object.freeze({ repository, installationId });
	const { events, mode = "dry-run" } = host;
	const configured = { ...host.schedules };
	const lifetime = new AbortController();
	let active = false;
	const matches = (connection: RelayConnection) =>
		active &&
		connection.repository === repository &&
		connection.installationId === installationId;
	const allowed = (role: Role | "queue", connection: RelayConnection) => {
		if (!matches(connection)) return false;
		try {
			return (
				host.authorize(role, target) === true &&
				(role === "queue"
					? mode === "execute" && host.queueEnabled(target) === true
					: configured[role] === host.schedules[role] &&
						configured[role]?.enabled(target) === true)
			);
		} catch {
			return false;
		}
	};
	const schedules: Schedules = {};
	for (const role of roles) {
		const schedule = configured[role];
		if (!schedule) continue;
		schedules[role] = {
			...(mode === "execute" && schedule),
			intervalMs: schedule.intervalMs,
			enabled: (connection) => allowed(role, connection),
			async run(evidence, signal, ...checkpoint) {
				signal.throwIfAborted();
				if (!allowed(role, target)) throw new Error("CI role paused");
				if (mode === "execute")
					return schedule.run(evidence, signal, ...checkpoint);
				const { number, headSha } = evidence.review;
				input.report(
					JSON.stringify({ event: "agent.preview", role, number, headSha }),
				);
			},
		};
	}
	const { createEvidenceScheduler, githubEvidenceRead } = await import(
		"@hobo/ci-agent/relay"
	);
	const read = githubEvidenceRead(input.github);
	const delivery = z.object({
		installation: z.object({ id: z.literal(installationId) }),
		repository: z.object({ full_name: z.literal(repository) }),
	});
	if (
		events &&
		(!Number.isSafeInteger(events.ownActorId) || events.ownActorId < 1)
	)
		throw new Error("CI engineering requires its GitHub actor ID.");
	await mkdir(input.directory, { recursive: true, mode: 0o700 });
	const scheduler = createEvidenceScheduler({
		journalPath: join(
			input.directory,
			mode === "execute" ? "engineering.sqlite" : "engineering-preview.sqlite",
		),
		schedules,
		queueEnabled: (connection) => allowed("queue", connection),
		read: (connection, path, signal) => {
			if (!roles.some((role) => allowed(role, connection)))
				throw new Error("CI evidence read denied");
			return read(target, path, signal);
		},
		...(events && {
			events: {
				ownActorId: events.ownActorId,
				verify: (body: Uint8Array, signature: string) =>
					active &&
					verifyIngressForward(input.webhookSecret, body, signature) &&
					delivery.safeParse(JSON.parse(new TextDecoder().decode(body)))
						.success,
			},
		}),
		onFailure: (role) =>
			input.report(JSON.stringify({ event: "agent.schedule_failed", role })),
	});
	const evidence: EvidenceScheduler = {
		...scheduler,
		close() {
			if (lifetime.signal.aborted) return;
			active = false;
			lifetime.abort();
			scheduler.close();
		},
	};
	return {
		evidence,
		async activate() {
			if (active || lifetime.signal.aborted) return;
			try {
				await events?.subscribe(evidence.receive, lifetime.signal);
				active = !lifetime.signal.aborted;
			} catch {
				evidence.close();
				throw new Error("CI engineering event subscription failed.");
			}
		},
	};
}
