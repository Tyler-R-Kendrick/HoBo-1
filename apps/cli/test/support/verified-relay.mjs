const original = globalThis.fetch;
const origin = "https://hobo-ci.vercel.app";
let started = false;
let confirmed = false;
globalThis.fetch = async (input, options) => {
	const url = String(input);
	if (!url.startsWith(origin)) return original(input, options);
	if (options.method !== "POST" || options.redirect !== "error")
		throw new Error("invalid relay request");
	if (url === `${origin}/owner-login/device` && !started) {
		started = true;
		return Response.json({
			verification_uri: "https://github.com/login/device",
			user_code: "ABCD-EFGH",
			device_code: "D".repeat(52),
			expires_in: 600,
			interval: 1,
		});
	}
	if (
		url === `${origin}/owner-login/token` &&
		started &&
		!confirmed &&
		JSON.parse(options.body).device_code === "D".repeat(52)
	) {
		confirmed = true;
		return Response.json({ session_token: "S".repeat(52), expires_in: 300 });
	}
	throw new Error("unexpected relay request");
};
