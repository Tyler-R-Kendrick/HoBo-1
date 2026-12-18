package release_actions

import "list"

#ActionDigest:      string & =~"^sha256:[0-9a-f]{64}$"
#ActionName:        string & =~"^[A-Za-z0-9][A-Za-z0-9._+-]{0,95}$"
#RequestReason:     string & =~"^[A-Za-z0-9][A-Za-z0-9 .,_-]{0,255}$"
#RequestKey:        string & =~#"^[^\x00-\x1f\x7f]{1,128}$"# & =~#"\S"#
#InspectParameters: {subscription: #ActionName}
#AdoptParameters:   {candidateId: #ActionDigest}
#ProposeParameters: {targetId: #ActionDigest}
#PlanParameters:    {planDigest: #ActionDigest}
#ResolveParameters: {
	planDigest:     #ActionDigest
	evidenceDigest: #ActionDigest
	outcome:        "accepted" | "absent"
}
#ReleaseActionParameters: #InspectParameters | #AdoptParameters | #ProposeParameters | #PlanParameters | #ResolveParameters
#InspectAction: {
	v!:        1
	verb!:     "inspect-source"
	app:       #ActionName
	subjectId: #ActionName
	params:    #InspectParameters
}
#AdoptAction: {
	v!:              1
	app:             #ActionName
	expectedVersion: int & >=0 & <=9007199254740991
	reason:          #RequestReason
	idempotencyKey:  #RequestKey
	verb!:           "adopt"
	subjectId:       #ActionName
	params:          #AdoptParameters
}
#ProposeAction: {
	v!:              1
	app:             #ActionName
	expectedVersion: int & >=0 & <=9007199254740991
	reason:          #RequestReason
	idempotencyKey:  #RequestKey
	verb!:           "propose"
	subjectId:       #ActionDigest
	params:          #ProposeParameters
}
#PlanAction: {
	v!:              1
	app:             #ActionName
	expectedVersion: int & >=0 & <=9007199254740991
	reason:          #RequestReason
	idempotencyKey:  #RequestKey
	verb!:           "approve" | "reject" | "execute" | "pause" | "resume" | "retry" | "recover"
	subjectId:       #ActionDigest
	params:          #PlanParameters
}
#ResolveAction: {
	v!:              1
	app:             #ActionName
	expectedVersion: int & >=0 & <=9007199254740991
	reason:          #RequestReason
	idempotencyKey:  #RequestKey
	verb!:           "resolve-uncertain"
	subjectId:       #ActionDigest
	params:          #ResolveParameters
}
#ReleaseActionRequest: #InspectAction | #AdoptAction | #ProposeAction | #PlanAction | #ResolveAction
#ReleaseActionReason:  "INSPECTED" | "ACCEPTED" | "INVALID_REQUEST" | "METHOD_NOT_ALLOWED" | "PAYLOAD_TOO_LARGE" | "UNSUPPORTED_MEDIA_TYPE" | "UNAUTHENTICATED" | "DENIED" | "NOT_FOUND" | "UNAVAILABLE" | "THROTTLED" | "UNSUPPORTED" | "BUILD_REQUIRED" | "SOURCE_PENDING" | "SOURCE_DENIED" | "SOURCE_UNSUPPORTED" | "SOURCE_CANCELLED" | "LIMIT_EXCEEDED" | "INTEGRITY_MISMATCH" | "UNTRUSTED_PUBLISHER" | "WRONG_TARGET" | "INCOMPATIBLE" | "APPROVAL_REQUIRED" | "SELF_APPROVAL" | "STALE_PLAN" | "CONFLICT" | "UNKNOWN_OUTCOME" | "INSUFFICIENT_EVIDENCE" | "RECOVERY_UNAVAILABLE" | "REVOKED"
#ReleaseActionResponse: {
	v!:            1
	decision:      "inspected" | "accepted" | "denied" | "uncertain"
	reason:        #ReleaseActionReason
	remediation:   string & !=""
	app?:          #ActionName
	subjectId?:    #ActionName | #ActionDigest
	operationId?:  #ActionDigest
	evidenceRefs!: [...#ActionDigest] & list.MaxItems(64)
	observedAt:    int & >=0 & <=9007199254740991
}
