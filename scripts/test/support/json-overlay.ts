export function withFields<Fixture extends object>(
	fixture: Fixture,
	fields: Partial<Fixture>,
): Fixture {
	return Object.assign(Object.create(null), fixture, fields);
}
