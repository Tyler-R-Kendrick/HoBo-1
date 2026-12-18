package npm

#NpmTarballSubject: {
	name: string & =~"^pkg:npm/.+@.+$"
	digest: {
		sha256: string & =~"^[a-f0-9]{64}$"
		sha512: string & =~"^[a-f0-9]{128}$"
	}
}
