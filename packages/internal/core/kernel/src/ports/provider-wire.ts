import type { Message } from "@bufbuild/protobuf";

export type WireFields<TWire extends Message> = Omit<
	TWire,
	"$typeName" | "$unknown"
>;

export type DomainView<
	TWire extends Message,
	TRefined extends {
		[K in keyof TRefined]: K extends keyof WireFields<TWire> ? unknown : never;
	},
	TDropped extends keyof WireFields<TWire> = never,
> = Readonly<Omit<WireFields<TWire>, keyof TRefined | TDropped>> & {
	readonly [K in keyof TRefined]: TRefined[K];
};
