package management

#NetbirdPeer: {
	id:        string & !=""
	name:      string & !=""
	ip:        string
	connected: bool
	dnsLabel?: string
}

#NetbirdNameserver: {
	ip:      string
	nsType?: string
}

#NetbirdDnsNameserverGroup: {
	id?:          string
	name:         string
	description?: string
	nameservers:  [...#NetbirdNameserver]
	domains:      [...string]
	enabled:      bool
	primary?:     bool
}
