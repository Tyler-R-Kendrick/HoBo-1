import type * as Wit from "@hobo/runtime-wit/notification";

export interface NotificationWitHost {
	readonly send: typeof Wit.send;
	readonly revoke: () => void;
}
export const NOTIFICATION_WIT_INTERFACE =
	"hobo:notification/notification@0.1.0";
export const NOTIFICATION_WIT_ALIAS = "hobo:notification/notification";
export type NotificationAsyncImports = Readonly<{
	readonly [NOTIFICATION_WIT_INTERFACE]: NotificationWitHost;
	readonly [NOTIFICATION_WIT_ALIAS]: NotificationWitHost;
}>;
export interface NotificationAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: NotificationAsyncImports) => T | Promise<T>;
}
