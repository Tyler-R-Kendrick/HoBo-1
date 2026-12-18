package release

#ReleaseName: =~"^[a-z][a-z0-9_-]{0,62}$"
#Image:       =~"^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*@sha256:[a-f0-9]{64}$"
#Locator:     =~"^[A-Z][A-Z0-9_]{0,126}$"
#Target:      =~"^(/[A-Za-z0-9_-]+)+$"
#Port:        int & >0 & <=65535
#ServiceRole: "web" | "worker" | "database"
#Dependency: {
	condition: "service_started" | "service_healthy"
	required?: true
	restart?:  false
}
#PublicPort: {
	target:    #Port
	published: =~"^[1-9][0-9]{0,4}$"
	protocol?: "tcp"
	mode?:     "ingress"
}
#DurableMount: {
	type:   =~"^volume$"
	source: #ReleaseName
	target: #Target
}
#ReleaseCoordinates: {
	tenant:      #ReleaseName
	project:     #ReleaseName
	environment: #ReleaseName
}
