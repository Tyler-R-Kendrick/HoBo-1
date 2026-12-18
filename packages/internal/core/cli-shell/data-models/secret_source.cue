package clishell

#OptionKind: "value" | "switch" | "secret"

#SecretSource: "-" | (string & !="" & !~"^-" & !~"[\u0000\r\n]")
