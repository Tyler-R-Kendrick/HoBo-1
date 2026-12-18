import {
	testMachineAdvert as advert,
	testRelayJobMessage as message,
	testRouteRequest as request,
	InMemoryRunnerOrderSource as Source,
} from "@hobo/ci-core/runner-order/testing";
import { githubRunnerCatalog, machineLabels } from "./runner-order.js";

export class InMemoryRunnerOrderSource extends Source {
	constructor(orders?: ReadonlyMap<string, string>) {
		super(orders, githubRunnerCatalog);
	}
}

export function testRelayJobMessage(init: Parameters<typeof message>[0] = {}) {
	return message({ inputs: [["github", "ubuntu-24.04"]], ...init });
}

export function testRouteRequest(...args: Parameters<typeof request>) {
	const value = request(...args);
	const input = value.inputs[0];
	if (input) {
		input.key = "github";
		input.labels = ["ubuntu-24.04"];
	}
	return value;
}

export function testMachineAdvert(init: Parameters<typeof advert>[0] = {}) {
	return advert({ labels: [...machineLabels("linux", "x64")], ...init });
}
