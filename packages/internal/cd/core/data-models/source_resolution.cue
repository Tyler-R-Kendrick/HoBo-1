package resolution

import (
	"list"
	"strings"
)

#ResolutionPendingMeta: {
	idempotencyKey:  =~"^pending:[0-9a-f]{64}$"
	candidateId:     =~"^sha256:[0-9a-f]{64}$"
	cursor:          string & strings.MaxRunes(4096)
	decisionId:      string & !=""
	code!:           "SOURCE_PENDING"
	attempt:         int & >=0 & <=5
	nextAttemptAtMs: int & >=0 & <=9007199254740991
	operator:        bool
}

#ResolutionVerifiedMeta: {
	idempotencyKey: =~"^resolved:[0-9a-f]{64}$"
	candidateId:    =~"^sha256:[0-9a-f]{64}$"
	decisionId:     string & !=""
	origin:         =~"^sha256:[0-9a-f]{64}$"
	evidence:       [...=~"^sha256:[0-9a-f]{64}$"]
	operator:       bool
}

#PrivateSourceOrigin: {
	origin:     =~"^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?[.])+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(:[1-9][0-9]{0,4})?$" & !~"^https://(metadata|instance-data)[.]" & !~"[.]localhost(:[0-9]+)?$"
	addresses!: [...string & =~"^[0-9A-Fa-f.:]{2,45}$"] & list.MinItems(1) & list.MaxItems(16) & list.UniqueItems()
}

#PrivateSourceOrigins: [...#PrivateSourceOrigin] & list.MinItems(1) & list.MaxItems(2)
