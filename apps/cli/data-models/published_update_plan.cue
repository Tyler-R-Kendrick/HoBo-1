package hobo

#ExpoReleaseDigest: =~"^sha256:[0-9a-f]{64}$"
#ExpoReleaseName:   =~"^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$"
#ExpoReleaseId:     =~"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"

#PublishedUpdatePin: {
	updateId:          #ExpoReleaseId
	runtimeVersion:    #ExpoReleaseName
	nativeFingerprint: #ExpoReleaseDigest
	manifestDigest:    #ExpoReleaseDigest
}

#PublishedUpdateGroup: {
	projectId:    #ExpoReleaseId
	branchId:     #ExpoReleaseId
	headRevision: #ExpoReleaseName
	groupId:      #ExpoReleaseId
	ios:          #PublishedUpdatePin
	android:      #PublishedUpdatePin
}

#PublishedUpdateMapping: {
	projectId: #ExpoReleaseId
	channel:   #ExpoReleaseName
	branchId:  #ExpoReleaseId
	revision:  #ExpoReleaseName
}

#PublishedUpdatePlan: {
	tenant:              #ExpoReleaseName
	accountId:           #ExpoReleaseName
	action:              "promote" | "restore"
	current:             #PublishedUpdateMapping
	previous:            #PublishedUpdateGroup
	selected:            #PublishedUpdateGroup
	compatibilityDigest: #ExpoReleaseDigest
	signingKeyDigest:    #ExpoReleaseDigest
}
