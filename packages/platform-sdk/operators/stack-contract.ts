import type {
	ComposeAuthority,
	openPrivateDatabase,
	openReleaseStation,
	ReleaseController,
} from "@hobo/control-plane/release";
import type { Clock } from "@hobo/core";
import type { SqliteConnection } from "@hobo/core/sqlite";
import type {
	DomainAuthority,
	DomainIntent,
} from "@hobo/management/operations";
import type {
	BackupSchedule,
	SnapshotObject,
	scheduledBackups,
} from "@hobo/trails/recovery";

export interface ApplicationStackHost {
	readonly source: string;
	readonly authority: ComposeAuthority;
	readonly generation: string;
	readonly predecessor?: {
		readonly attempt: string;
		readonly planHash: string;
		readonly grant: string;
	};
	readonly db: SqliteConnection;
	readonly actor: ReleaseController["actor"];
	readonly store: ReleaseController["store"];
	readonly journal: Parameters<
		ReturnType<typeof openReleaseStation>["releaseLeases"]
	>[0];
	readonly clock: Clock;
	readonly resources: Omit<
		Parameters<typeof openReleaseStation>[2],
		"transition"
	>;
	readonly database: Parameters<typeof openPrivateDatabase>[3];
	bind(consumer: string, reference: string): boolean;
	readonly domain: Omit<
		DomainIntent,
		"tenant" | "environment" | "routeRevision"
	>;
	readonly dns: Pick<DomainAuthority, "observe" | "replaceOwned">;
	readonly schedule: Omit<BackupSchedule, "app">;
	readonly backup: Omit<Parameters<typeof scheduledBackups>[1], "now">;
	capture(): Promise<readonly SnapshotObject[]>;
	authorize(
		action: "inspect" | "apply" | "backup" | "drill",
		digest?: string,
	): Promise<boolean>;
}

export interface ApplicationStackReview {
	readonly digest: string;
	readonly deploymentId: string;
	readonly planHash: string;
	readonly generation: string;
	readonly database: string;
	readonly volumes: readonly string[];
	readonly service: string;
	readonly port: number;
	readonly domain: string;
	readonly target: string;
	readonly ttlSeconds: number;
	readonly backupIntervalMs: number;
	readonly retain: number;
	readonly rpoMs: number;
	readonly rtoMs: number;
	readonly fallback: string;
	readonly hold: string | null;
}
export type ApplicationStackRecovery = Awaited<
	ReturnType<ReturnType<typeof scheduledBackups>["drill"]>
>;
export interface ApplicationStackReceipt {
	readonly digest: string;
	readonly deploymentId: string;
	readonly attempt: string;
	readonly service: string;
	readonly url: string;
	readonly domain: string;
	readonly target: string;
	readonly ttlSeconds: number;
	readonly certificate: "valid";
	readonly dnsRevision: string;
	readonly recovery: ApplicationStackRecovery;
}
export interface ApplicationStackStatus {
	readonly review: ApplicationStackReview;
	readonly active: boolean;
	readonly receipt: ApplicationStackReceipt | null;
}
export interface ApplicationStack {
	review(): Promise<ApplicationStackReview>;
	status(): Promise<ApplicationStackStatus>;
	apply(digest: string): Promise<ApplicationStackReceipt>;
	backup(digest: string): Promise<ApplicationStackRecovery>;
	drill(digest: string): Promise<ApplicationStackRecovery>;
}
