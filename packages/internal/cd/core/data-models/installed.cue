package installed

import "list"

#Reference: =~"^sha256:[0-9a-f]{64}$"
#Identifier: =~"^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$"
#Instant: =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$"
#Revision: =~"^(sha256:[0-9a-f]{64}|[A-Za-z0-9][A-Za-z0-9._+-]{0,255})$"

#InstallationWindowRecord: {
 app: #Identifier
 releaseId: #Reference
 memberKey: =~"^[a-z][a-z0-9-]{0,62}$"
 channel: #Identifier
 platform: "linux" | "darwin" | "win32" | "android" | "ios"
 revision: #Revision
 cohort: #Identifier
 targetId: #Identifier | #Reference
 stepId: #Identifier
 windowStart: #Instant
 windowEnd: #Instant
}

#InstallationReportRecord: {
 metric: "assigned" | "available" | "installed" | "healthy"
 unit: "assignments" | "devices"
 source: "agent" | "provider"
 revision: #Revision
 consent!: "granted"
 numerator?: uint32
 denominator: uint32 & >0
 contributors: uint32 & >0
 observedAt: #Instant
}

#InstallationObservedRecord: {
 windowRef: #Reference
 scopedId: #Reference
 report: #InstallationReportRecord
}

#InstallationClosedRecord: {
 windowRef: #Reference
 reason: "expired" | "deleted"
 closedAt: #Instant
 audit?: [...#InstallationReportRecord] & list.MaxItems(4)
}
