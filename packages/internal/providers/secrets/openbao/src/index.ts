import { createOpenBaoSecretsPort } from "./openbao-secrets-port.js";

export {
	createLocalStationOpenBaoSecretsPort,
	createOpenBaoSecretsPort,
} from "./openbao-secrets-port.js";

export const openBaoFleetStore = {
	kind: "openbao",
	open(
		config: Readonly<{
			address: string;
			role: string;
			mountPath: string;
			namespace: string;
		}>,
		identityToken: string,
	) {
		return createOpenBaoSecretsPort({
			openbaoAddr: config.address,
			role: config.role,
			svidJwt: identityToken,
			mountPath: config.mountPath || "secret",
			namespace: config.namespace,
			fetch: (url, init) => fetch(url, init),
			offline: false,
		});
	},
};
