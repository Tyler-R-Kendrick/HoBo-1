package s3

#S3StoreLocation: {
	endpoint:       string & =~"^https://[^/?#@]+(/[^?#]*)?$"
	bucket:         string & =~"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$"
	region:         string & =~"^[a-z0-9-]{1,32}$"
	credential_ref: string & =~"[^[:space:]]"
}
