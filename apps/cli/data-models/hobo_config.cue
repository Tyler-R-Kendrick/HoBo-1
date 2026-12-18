package hobo

#HoboConfig: {
	"$schema"?: string
	relay:      #HoboRelay
}

#HoboRelayOrigin: string & =~"^https://[a-z0-9.-]+(:(6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[1-9][0-9]{0,3}))?$"

#HoboRelay: {
	origin: #HoboRelayOrigin
	ci?:    #HoboRelayOrigin
	cd?:    #HoboRelayOrigin
}
