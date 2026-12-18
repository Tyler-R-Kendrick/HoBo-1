package management

#OperationName: string & =~"^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$"
#HostSample: {
    architecture: #OperationName
    runtime: #OperationName
    privateIngress: bool
    writable: bool
    cpuSlots: uint32
    memoryMiB: uint32
    diskMiB: uint32
}
#HostLease: {
    tenant: #OperationName
    host: #OperationName
    principal: #OperationName
    generation: int & >=1 & <=9007199254740991
    expiresMs: int & >=1 & <=9007199254740991
}
