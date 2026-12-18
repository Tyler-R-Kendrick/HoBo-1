export const YARD_GENERATION_CONNECTORS = {
	azure: {
		kind: "azure",
		providerId: "azure",
		id: "connector:azure-yard-generator",
		progressKinds: ["resourceGroup.created", "managedEnvironment.created"],
		readyKind: "managedEnvironment.ready",
		externalRefKeys: [
			"resourceGroup",
			"managedEnvironmentId",
			"subscriptionRef",
			"tenantRef",
		],
		started: {
			kinds: [
				"resourceGroup.created",
				"Microsoft.Resources/resourceGroups/write",
			],
			refs: {
				resourceGroup: ["resourceGroup", "name"],
				subscriptionRef: ["subscriptionRef"],
			},
		},
		provisioned: {
			kinds: [
				"managedEnvironment.created",
				"Microsoft.App/managedEnvironments/write",
			],
			refs: {
				managedEnvironmentId: ["managedEnvironmentId", "id"],
			},
		},
		readyId: "id",
		provisionedId: "environmentId",
		useObservedAt: true,
	},
	aws: {
		kind: "aws",
		providerId: "aws",
		id: "connector:aws-yard-generator",
		progressKinds: ["vpc.created", "ecs.cluster.created"],
		readyKind: "ecs.cluster.ready",
		externalRefKeys: ["vpcId", "clusterArn", "accountRef"],
		started: {
			kinds: ["vpc.created", "ec2:CreateVpc"],
			refs: {
				vpcId: ["vpcId", "id"],
			},
		},
		provisioned: {
			kinds: ["ecs.cluster.created", "ecs:CreateCluster"],
			refs: {
				clusterArn: ["clusterArn", "id"],
			},
		},
		readyId: "clusterArn",
		provisionedId: "clusterArn",
		useObservedAt: false,
	},
	gcp: {
		kind: "gcp",
		providerId: "gcp",
		id: "connector:gcp-yard-generator",
		progressKinds: ["network.created", "cloudRun.service.created"],
		readyKind: "cloudRun.ready",
		externalRefKeys: ["network", "serviceName", "projectRef"],
		started: {
			kinds: ["network.created", "compute.networks.create"],
			refs: {
				network: ["network", "name"],
			},
		},
		provisioned: {
			kinds: ["cloudRun.service.created", "run.services.create"],
			refs: {
				serviceName: ["serviceName", "id"],
			},
		},
		readyId: "serviceName",
		provisionedId: "serviceName",
		useObservedAt: false,
	},
} as const;

export const BROKER_CONNECTOR_DEFINITIONS = [
	{ kind: "custom", requiredSettings: [] },
	{ kind: "github-app", requiredSettings: ["appId", "installationId"] },
	{ kind: "pulumi", requiredSettings: ["organization"] },
	{ kind: "azure", requiredSettings: ["subscriptionId", "tenantId"] },
	{ kind: "vercel", requiredSettings: ["teamId"] },
	{ kind: "cloudflare", requiredSettings: ["accountId"] },
	{
		kind: "agent37",
		requiredSettings: ["workspaceId"],
		httpsOrigins: {
			apiOrigin: "api.agent37.com",
			execOrigin: "sandbox.agent37.app",
		},
	},
] as const;
