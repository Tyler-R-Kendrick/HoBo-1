import { camp } from "@hobo/camps";

export const placement = {
	yardName: "{{name}}-yard",
	camps: [camp("{{peerCamp}}", { envType: "{{envType}}" })],
};
