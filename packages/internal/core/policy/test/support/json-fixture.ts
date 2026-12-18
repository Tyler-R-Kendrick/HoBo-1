export type JsonFixture =
	| string
	| number
	| boolean
	| null
	| undefined
	| readonly JsonFixture[]
	| JsonFixtureObject;

export type JsonFixtureObject = { readonly [key: string]: JsonFixture };

export type FlagFixture = Readonly<Record<string, JsonFixture>>;
