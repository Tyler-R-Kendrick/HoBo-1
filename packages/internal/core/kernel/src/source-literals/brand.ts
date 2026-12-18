declare const safeIdent: unique symbol;
declare const safeLiteral: unique symbol;

export type SourceLanguage = "typescript" | "cedar" | "shell" | "yaml";

export type SafeIdent<Language extends SourceLanguage> = string & {
	readonly [safeIdent]: Language;
};

export type SafeLiteral<Language extends SourceLanguage> = string & {
	readonly [safeLiteral]: Language;
};

export type SafeFragment<Language extends SourceLanguage> =
	| SafeIdent<Language>
	| SafeLiteral<Language>;

export type UnsafeSourceReason =
	| "not-an-identifier"
	| "reserved-word"
	| "shadows-global"
	| "taken"
	| "unrepresentable";

export class UnsafeSourceNameError extends TypeError {
	readonly language: SourceLanguage;
	readonly reason: UnsafeSourceReason;
	readonly value: string;

	constructor(
		language: SourceLanguage,
		reason: UnsafeSourceReason,
		value: string,
	) {
		super(
			`${JSON.stringify(value)} cannot be emitted as ${language} source: ${reason}`,
		);
		this.name = "UnsafeSourceNameError";
		this.language = language;
		this.reason = reason;
		this.value = value;
	}
}

export function brandIdent<Language extends SourceLanguage>(
	text: string,
): SafeIdent<Language> {
	return text as SafeIdent<Language>;
}

export function brandLiteral<Language extends SourceLanguage>(
	text: string,
): SafeLiteral<Language> {
	return text as SafeLiteral<Language>;
}

export function hexEscape(char: string, width: number): string {
	return (char.codePointAt(0) ?? 0).toString(16).padStart(width, "0");
}
