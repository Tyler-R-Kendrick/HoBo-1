import { ownerFailure } from "./owner-device-failure.js";
import {
	forgetDeviceStore as forget,
	hasDeviceStore as inspect,
} from "./owner-device-store.js";

export {
	OwnerDeviceFailure,
	type OwnerDeviceFailureCode,
} from "./owner-device-failure.js";
export {
	type DeviceNotice,
	runOwnerDevice,
} from "./owner-device-operations.js";
export type { DeviceStorePolicy } from "./owner-device-store.js";

function storeOperation<T>(run: () => T) {
	try {
		return run();
	} catch (error) {
		throw ownerFailure(
			error instanceof Error ? error : undefined,
			"HOBO_OWNER_PERSISTENCE_UNAVAILABLE",
		);
	}
}
export function hasDeviceStore(cwd: string) {
	return storeOperation(() => inspect(cwd));
}
export function forgetDeviceStore(cwd: string) {
	return storeOperation(() => forget(cwd));
}
