// Constraints for the secret-capture MCP App's records (secret_capture.proto).
// Field names are the protobuf JSON names. Every definition is closed: a
// record that tries to carry the secret itself (a `value`, `secret` or
// `plaintext` field) does not unify with any of them.
package mcp_secret_capture

import "strings"

#Name:    string & =~"^[A-Z][A-Z0-9_]{0,63}$"
#Target:  "runtime" | "deploy" | "writer"
#Channel: "mcp-app" | "url-elicitation" | "loopback-page"
#State:   "awaiting-owner" | "stored" | "authorized" | "expired" | "closed"
#Ticket:  string & =~"^cap_[A-Za-z0-9_-]{22}$"
#Time:    string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,3})?Z$"
#B64u:    string & =~"^[A-Za-z0-9_-]+$"

#SecretCaptureSpec: {
	name:     #Name
	target:   #Target
	label:    string & =~"^[^\\n]{1,80}$"
	purpose:  string & =~"^[^\\n]{1,240}$"
	minBytes: int & >=1
	maxBytes: int & >=minBytes & <=32768
	charset:  "printable-line" | "printable-multiline"
	pattern?: string & =~"^\\^.*\\$$"
}

#SecretCaptureKey: {
	kty: "EC"
	crv: "P-256"
	x:   #B64u & =~"^.{43}$"
	y:   #B64u & =~"^.{43}$"
}

#SecretCaptureTicket: {
	ticketId:  #Ticket
	name:      #Name
	target:    #Target
	channel:   #Channel
	state:     #State
	openedAt:  #Time
	expiresAt: #Time
	url?:      string & =~"^http://127\\.0\\.0\\.1:[0-9]{1,5}/capture/cap_[A-Za-z0-9_-]{22}(#[A-Za-z0-9_-]{43})?$"
	key?:      #SecretCaptureKey
	label?:    string & =~"^[^\n]{1,80}$"
	purpose?:  string & =~"^[^\n]{1,240}$"
	charset?:  "printable-line" | "printable-multiline"
	maxBytes?: int & >=1 & <=32768
	// Only the fallback channels have a page; only the app channel seals in
	// the host.
	if channel == "mcp-app" {url?: _|_}
}

#SecretCaptureSealed: {
	ticketId:   #Ticket
	epk:        #SecretCaptureKey
	iv:         #B64u & =~"^.{16}$"
	ciphertext: #B64u & strings.MinRunes(22) & strings.MaxRunes(44000)
}

#SecretCaptureReceipt: {
	ticketId: #Ticket
	name:     #Name
	stored:   bool
	status:   "stored" | "authorized"
	if status == "stored" {stored: true}
	if status == "authorized" {stored: false}
}

#SecretCaptureRefusal: {
	code:      string & =~"^(SECRET_[A-Z_]+|MCP_APPS_NOT_NEGOTIATED)$"
	message:   string & =~"^[^\\n]{1,400}$"
	nextStep?: string & =~"^[^\\n]{1,400}$"
	name?:     #Name
}

#SecretCaptureEvent: {
	schemaVersion: "hobo.secret-capture/v1"
	type:          "secret.CaptureOpened" | "secret.CaptureStored" | "secret.CaptureAuthorized" | "secret.CaptureRejected" | "secret.CaptureRefused" | "secret.CaptureExpired" | "secret.CaptureClosed"
	seq:           int & >=1
	time:          #Time
	ticketId?:     #Ticket
	name?:         #Name
	target?:       #Target
	channel?:      #Channel
	code?:         string & =~"^[A-Za-z0-9_-]{1,64}$"
}

// The scoped fixture corpus (fixtures/secret_capture/) is vetted against
// this union.
#SecretCapture: #SecretCaptureSpec | #SecretCaptureTicket | #SecretCaptureSealed | #SecretCaptureReceipt | #SecretCaptureRefusal | #SecretCaptureEvent
