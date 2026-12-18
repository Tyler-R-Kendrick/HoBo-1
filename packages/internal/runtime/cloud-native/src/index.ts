export {
	type CloudNativeHostProvider,
	type CloudNativeProviderId,
	type CloudNativeRuntimeHostOptions,
	createCloudNativeRuntimeHost,
	createMockCloudNativeProvider,
	defaultCloudNativeProviders,
	ensureCloudNativeRuntime,
} from "./host.js";

export const HOBO_RUNTIME_CLOUD_NATIVE_PACKAGE = "@hobo/runtime-cloud-native";
