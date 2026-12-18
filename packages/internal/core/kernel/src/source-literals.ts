export {
	type SafeFragment,
	type SafeIdent,
	type SafeLiteral,
	type SourceLanguage,
	UnsafeSourceNameError,
	type UnsafeSourceReason,
} from "./source-literals/brand.js";
export {
	CEDAR_RESERVED_WORDS,
	cedarEntityUid,
	quoteCedarEntityType,
	quoteCedarIdent,
	quoteCedarString,
} from "./source-literals/cedar.js";
export {
	quoteShellString,
	quoteShellVariable,
	quoteShellWords,
} from "./source-literals/shell.js";
export {
	isTypeScriptBindingName,
	quoteTypeScriptCommentLine,
	quoteTypeScriptIdent,
	quoteTypeScriptPropertyName,
	quoteTypeScriptString,
	TYPESCRIPT_GLOBALS,
	TYPESCRIPT_RESERVED_WORDS,
} from "./source-literals/typescript.js";
export { quoteYamlString } from "./source-literals/yaml.js";
