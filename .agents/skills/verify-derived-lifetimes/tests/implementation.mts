import { boundedExpiryMs, isFresh } from '../../../../packages/internal/core/kernel/src/freshness.ts';

const MAX_TIME = 12;
const failures: string[] = [];
for (let now = 0; now <= MAX_TIME; now++) {
  for (let ttl = 0; ttl <= MAX_TIME; ttl++) {
    for (let source = 0; source <= MAX_TIME; source++) {
      const expiry = boundedExpiryMs(now, ttl, source);
      if (expiry !== Math.min(now + ttl, source))
        failures.push(`boundedExpiryMs(${now}, ${ttl}, ${source}) = ${expiry}, model DerivedExpiry = ${Math.min(now + ttl, source)}`);
      for (let skew = 0; skew <= 3; skew++) {
        const modelFresh = now - source < ttl && source - now <= skew;
        if (isFresh(source, now, ttl, skew) !== modelFresh)
          failures.push(`isFresh(${source}, ${now}, ${ttl}, ${skew}) differs from model Fresh`);
      }
    }
  }
}
for (const unusable of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
  if (boundedExpiryMs(unusable, 1, 5) !== 0) failures.push(`boundedExpiryMs accepted now=${unusable}`);
  if (boundedExpiryMs(1, unusable, 5) !== 0) failures.push(`boundedExpiryMs accepted ttl=${unusable}`);
  if (boundedExpiryMs(1, 1, unusable) !== 0) failures.push(`boundedExpiryMs accepted source=${unusable}`);
}
if (failures.length > 0) {
  process.stderr.write(`${failures.slice(0, 20).join('\n')}\n`);
  process.exit(1);
}
process.stdout.write('freshness helpers agree with DerivedLifetimes on every small tuple\n');
