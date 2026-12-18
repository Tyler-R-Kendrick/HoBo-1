/** A third-party secret store the flow can deposit into. */
export interface SecretStoreOption {
	readonly id: string;
	readonly label: string;
	/** How a workload reads it back without a stored secret. */
	readonly signIn: "oidc" | "service-account";
	readonly recommended: boolean;
}

export type ConnectProvider = string;

/** One setting a `configure` step asks for. */
export interface ConfigField {
	readonly name: string;
	readonly label: string;
	readonly description?: string;
	/**
	 * `secret` is never shown back or kept by the page: the flow writes it
	 * straight to the secret store. `choice` offers `options`.
	 */
	readonly kind: "text" | "url" | "secret" | "choice";
	readonly required: boolean;
	readonly value?: string;
	readonly options?: readonly {
		readonly value: string;
		readonly label: string;
		readonly description?: string;
	}[];
	/** A server-side error to show under the field after a refused submit. */
	readonly error?: string;
}

// domain-view: parse-don't-validate parsed/derived step the flow returns; its wire form is ConnectViewRecord.step in data-models/connect_ui.proto.
export type ConnectStep = { readonly providerLabel?: string } & (
	| {
			/**
			 * Collect what is missing to finish the flow: settings (kept in the
			 * project's configuration) and secrets (written to the store only).
			 */
			readonly kind: "configure";
			readonly provider: ConnectProvider;
			readonly title: string;
			readonly reason: string;
			readonly fields: readonly ConfigField[];
			/** Explain a consequential submit before an agent may trigger it. */
			readonly submitConfirm?: string;
	  }
	| {
			readonly kind: "choose-secret-store";
			readonly provider: ConnectProvider;
			readonly stores: readonly SecretStoreOption[];
	  }
	| {
			readonly kind: "provider-consent";
			readonly provider: ConnectProvider;
			readonly title: string;
			readonly description: string;
			readonly explanation: readonly string[];
			readonly actionLabel: string;
			readonly confirm: string;
	  }
	| {
			readonly kind: "depositing";
			readonly provider: ConnectProvider;
			readonly store: SecretStoreOption["id"];
			readonly done: number;
			readonly total: number;
	  }
	| {
			readonly kind: "connected";
			readonly provider: ConnectProvider;
			/** Where the result lives: a secret store, or `the Yard registry`. */
			readonly store: string;
			/** Store references, never values. */
			readonly references: readonly string[];
			readonly nextHint: string;
			readonly link:
				| { readonly label: string; readonly href: string }
				| undefined;
	  }
	| {
			readonly kind: "failed";
			readonly provider: ConnectProvider;
			readonly message: string;
			readonly remediation: readonly string[];
	  }
);

/** True once the flow cannot take another action. */
export function isTerminalStep(step: ConnectStep): boolean {
	return step.kind === "connected" || step.kind === "failed";
}

/** The actions a connect page may dispatch. The flow decides each one. */
export const CONNECT_ACTIONS = Object.freeze([
	"connect.submit",
	"connect.chooseStore",
	"connect.start",
	"connect.cancel",
] as const);

export type ConnectActionName = (typeof CONNECT_ACTIONS)[number];

const CONNECT_ACTION_SET: ReadonlySet<string> = new Set(CONNECT_ACTIONS);

export function isConnectAction(name: string): name is ConnectActionName {
	return CONNECT_ACTION_SET.has(name);
}

export function providerLabel(provider: ConnectProvider): string {
	return provider.replace(/^./u, (c) => c.toUpperCase());
}
