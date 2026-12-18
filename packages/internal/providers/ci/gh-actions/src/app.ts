import { bindle } from "@hobo/bindles";
import { ciBucketCacheBindle, ciDatabaseCacheBindle } from "@hobo/ci-core/app";

export const ciGithubAppBindle = bindle("hobo-ci-github-app", (b) => ({
	app: b.api(),
}));

export const ciD1CacheBindle = ciDatabaseCacheBindle("hobo-ci-d1-cache");
export const ciPostgresCacheBindle = ciDatabaseCacheBindle(
	"hobo-ci-postgres-cache",
);
export const ciUpstashBlobCacheBindle = ciBucketCacheBindle(
	"hobo-ci-upstash-blob-cache",
);
