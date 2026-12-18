package core

#JobAttemptId: string & =~"^[A-Za-z0-9_-]{16,64}$"
#JobSubmitRequestRecord: {
	attemptId:    #JobAttemptId
	payload:      bytes
	_payloadSize: len(payload) & <=4096
}
#JobAcceptedRecord: {
	attemptId: #JobAttemptId
	receipt:   string & !="" & len(receipt) <= 1024
}
#JobRejectedRecord: {
	code: "invalid-argument" | "unauthorized" | "capacity" | "unavailable"
}
#JobUnknownRecord: {attemptId: #JobAttemptId}
#JobSubmissionRecord: {
	accepted?: #JobAcceptedRecord
	rejected?: #JobRejectedRecord
	unknown?:  #JobUnknownRecord
} & ({accepted: _, rejected?: _|_, unknown?: _|_} | {accepted?: _|_, rejected: _, unknown?: _|_} | {accepted?: _|_, rejected?: _|_, unknown: _})
