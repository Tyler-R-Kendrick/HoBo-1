export default {
	test: {
		experimental: { fsModuleCache: true }, include: [
			"test/fleet-start-hook-receipt.test.ts",
			"test/strict-github-assignment.test.ts",
			"test/fleet-start-handler.test.ts",
			"test/fleet-start-handler-integration.test.ts",
			"test/http-handler.test.ts",
			"test/service.test.ts",
		],
		maxWorkers: 1,
		fileParallelism: false,
	},
};