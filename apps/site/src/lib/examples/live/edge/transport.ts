export const edgeFetch: typeof fetch = async (url, options) => {
	const response = await fetch(url, { ...options, redirect: "manual" });
	if (response.status >= 300 && response.status < 400) {
		await response.body?.cancel();
		throw Error("Unexpected provider redirect.");
	}
	return response;
};
