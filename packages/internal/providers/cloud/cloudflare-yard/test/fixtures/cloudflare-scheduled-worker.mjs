export default {
	scheduled(_event, env, context) {
		context.waitUntil(
			env.HOBO_SCHEDULE_TARGET.fetch("https://scheduled.invalid/", {
				method: "POST",
			}),
		);
	},
};
