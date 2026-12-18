package release

import (
	"list"
	"strings"
)

#Digest:    =~"^sha256:[0-9a-f]{64}$"
#ReleaseId: #Digest
#Timestamp: =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$"
#Key:       =~"^[a-z][a-z0-9-]{0,62}$"
#Label:     =~"^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$"
#Opaque:    =~"^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$"
#OS:        "linux" | "darwin" | "win32" | "android" | "ios" | "portable"
#Arch:      "arm64" | "x64" | "universal"
#Entry:     string & strings.MaxRunes(240) & =~"^[a-zA-Z0-9_@][a-zA-Z0-9_.@+ -]*(/[a-zA-Z0-9_@][a-zA-Z0-9_.@+ -]*)*$" & !~"[. ](/|$)" & !~"(?i)(^|/)(con|prn|aux|nul|com[1-9]|lpt[1-9])([./]|$)" & !~"(?i)\\.(pem|p12|pfx|jks|keystore|key)$"

#ProviderRevisionRecord: {
	provider: #Key
	account:  #Opaque
	project:  #Opaque
	id:       #Opaque & !~"(?i)^(latest|production|current|stable|live|head)$"
}

#ReleaseFile: {
	version?: #Label & strings.MaxRunes(80)
	key:      #Key
	os:       #OS
	arch:     #Arch
	type!:    "static" | "service" | "native" | "worker" | "lambda" | "desktop" | "ios" | "android"
	entry!:   #Entry
	content:  #Digest
}
#ReleaseOCI: {
	version?: #Label & strings.MaxRunes(80)
	key:      #Key
	os:       #OS
	arch:     #Arch
	type!:    "oci"
	entry!:   "" | #Entry
	content:  #Digest
}
#ReleaseRevision: {
	key:      #Key
	os:       #OS
	arch:     #Arch
	type!:    "staged" | "worker" | "lambda" | "ios" | "android" | "expo"
	entry!:   ""
	revision: #ProviderRevisionRecord
}

#ReleaseMemberRecord: #ReleaseFile | #ReleaseOCI | #ReleaseRevision

#ReleaseRecord: {
	v!:      1
	app:     #Label
	version: #Label
	members: [...#ReleaseMemberRecord] & list.MinItems(1) & list.MaxItems(64)
}

#ReleaseBindingRecord: {
	key:          #Key
	freightId?:   #Digest
	evidenceRefs: [...string & !="" & strings.MaxRunes(256)] & list.MinItems(1) & list.MaxItems(64) & list.UniqueItems()
}

#ReleaseRecordedRecord: {
	releaseId:  #Digest
	release:    #ReleaseRecord
	bindings:   [...#ReleaseBindingRecord] & list.MinItems(1) & list.MaxItems(64)
	recordedAt: #Timestamp
	recordedBy: string & !="" & strings.MaxRunes(1024)
}

#ReleaseWithdrawnRecord: {
	releaseId:   #Digest
	reason:      string & !="" & strings.MaxRunes(1024)
	withdrawnAt: #Timestamp
	withdrawnBy: string & !="" & strings.MaxRunes(1024)
}
