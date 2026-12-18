package data_models

import "list"

#DnsId: string & =~"^[A-Za-z0-9_-]+$"

#DnsInventoryRecord: {
	id:      #DnsId
	name:    string & !=""
	type:    string & !=""
	content: string
	ttl?:    int & >=1
	...
}

#DnsPagination: {
	page:        int & >=1 & <=9007199254740991
	per_page:    int & >=1 & <=9007199254740991
	count:       int & >=0 & <=9007199254740991
	total_count: int & >=0 & <=9007199254740991
	total_pages: int & >=0 & <=9007199254740991
	...
}

#DnsInventoryPage: {
	success!:     true
	errors?:      []
	result!:      [...#DnsInventoryRecord]
	result_info?: #DnsPagination
	...
}

#DnsZone: {
	id:      #DnsId
	name?:   string & !=""
	status?: "active"
	...
}

#DnsZoneLookup: {
	success?:     true
	errors?:      []
	result!:      [...#DnsZone] & list.MinItems(1) & list.MaxItems(1)
	result_info?: #DnsPagination
	...
}

#DnsMutationAck: {
	success!: true
	errors?:  []
	...
}
