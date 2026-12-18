import {
	type PreviewChallenge,
	solvePreviewChallenge,
} from "@hobo/cloud-cloudflare";

self.onmessage = async (event: MessageEvent<PreviewChallenge>) => {
	try {
		const { k, g } = event.data;
		if (k > 8192 || k * g > 8000000) throw new Error("Work limit exceeded");
		self.postMessage(await solvePreviewChallenge(event.data));
	} catch {
		self.postMessage(null);
	}
};
