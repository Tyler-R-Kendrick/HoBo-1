export declare const file_fleet: GenFile;
export type PublicKeyRef = Message<"hobo.fleet.PublicKeyRef"> & {
    purpose: KeyPurpose;
    keyId: string;
    algorithm: KeyAlgorithm;
    value: string;
};
export declare const PublicKeyRefSchema: GenMessage<PublicKeyRef>;
export type SignedEnvelope = Message<"hobo.fleet.SignedEnvelope"> & {
    context: string;
    keyId: string;
    algorithm: KeyAlgorithm;
    payload: Uint8Array;
    signature: Uint8Array;
};
export declare const SignedEnvelopeSchema: GenMessage<SignedEnvelope>;
export type WitnessedEnvelope = Message<"hobo.fleet.WitnessedEnvelope"> & {
    authority?: SignedEnvelope | undefined;
    witness?: SignedEnvelope | undefined;
};
export declare const WitnessedEnvelopeSchema: GenMessage<WitnessedEnvelope>;
export type KeyBundle = Message<"hobo.fleet.KeyBundle"> & {
    memberId: string;
    sequence: number;
    keys: PublicKeyRef[];
    issuedAt: string;
    notAfter: string;
};
export declare const KeyBundleSchema: GenMessage<KeyBundle>;
export type SealedBox = Message<"hobo.fleet.SealedBox"> & {
    recipientKeyId: string;
    ephemeralPublicKey: string;
    nonce: Uint8Array;
    ciphertext: Uint8Array;
};
export declare const SealedBoxSchema: GenMessage<SealedBox>;
export type Platform = Message<"hobo.fleet.Platform"> & {
    os: string;
    arch: string;
};
export declare const PlatformSchema: GenMessage<Platform>;
export type Membership = Message<"hobo.fleet.Membership"> & {
    fleet: string;
    name: string;
    roles: Role[];
    joinedAt: string;
};
export declare const MembershipSchema: GenMessage<Membership>;
export type MemberRecord = Message<"hobo.fleet.MemberRecord"> & {
    memberId: string;
    tenant: string;
    kind: MemberKind;
    displayName: string;
    state: MemberState;
    memberships: Membership[];
    deviceClass: DeviceClass;
    attestationTier: AttestationTier;
    attestationDigest: string;
    identityJwk: string;
    identityThumbprint: string;
    retiredThumbprints: string[];
    keyBundle?: SignedEnvelope | undefined;
    platform?: Platform | undefined;
    region: string;
    agentVersion: string;
    owner: string;
    ownerAliases: string[];
    sponsor: string;
    credentialRef: string;
    endpointDigest: string;
    invitedBy: string;
    keyApprovedBy: string;
    acceptedBy: string;
    enrolledAt: string;
    stateChangedAt: string;
    stateReason: string;
    recordSequence: number;
    authorityIncarnation: number;
    issuedAt: string;
    notAfter: string;
};
export declare const MemberRecordSchema: GenMessage<MemberRecord>;
export type RepositoryRule = Message<"hobo.fleet.RepositoryRule"> & {
    repository: string;
    refs: string[];
    workflowDigests: string[];
};
export declare const RepositoryRuleSchema: GenMessage<RepositoryRule>;
export type OidcTrustRule = Message<"hobo.fleet.OidcTrustRule"> & {
    issuer: string;
    subjectPattern: string;
    requiredClaims: {
        [key: string]: string;
    };
    roles: Role[];
    sponsor: boolean;
};
export declare const OidcTrustRuleSchema: GenMessage<OidcTrustRule>;
export type ResidencyRule = Message<"hobo.fleet.ResidencyRule"> & {
    classifications: string[];
    allowedJurisdictions: string[];
    deniedJurisdictions: string[];
};
export declare const ResidencyRuleSchema: GenMessage<ResidencyRule>;
export type FleetPolicy = Message<"hobo.fleet.FleetPolicy"> & {
    approval: ApprovalMode;
    allowedKinds: MemberKind[];
    allowedRoles: Role[];
    allowedClasses: DeviceClass[];
    minAttestationTier: AttestationTier;
    orgMinSandbox: SandboxTier;
    workKinds: string[];
    repositories: RepositoryRule[];
    oidcTrust: OidcTrustRule[];
    deviceCaRootsPem: string[];
    egressAllow: string[];
    memberQuotaPerPrincipal: number;
    minAgentVersion: string;
    residency?: ResidencyRule | undefined;
    allowHostDocker: boolean;
    sessionPurposes: SessionPurpose[];
    labels: string[];
    keyBundleHours: number;
    failoverAfterMs: number;
    recoveryPointMs?: number | undefined;
    membershipEpochs: boolean;
};
export declare const FleetPolicySchema: GenMessage<FleetPolicy>;
export type FleetRecord = Message<"hobo.fleet.FleetRecord"> & {
    fleetId: string;
    tenant: string;
    owner: string;
    coordination: CoordinationMode;
    policy?: FleetPolicy | undefined;
    revision: number;
    updatedAt: string;
    updatedBy: string;
    issuedAt: string;
    notAfter: string;
};
export declare const FleetRecordSchema: GenMessage<FleetRecord>;
export type TrustRecord = Message<"hobo.fleet.TrustRecord"> & {
    tenant: string;
    sequence: number;
    authorityKeys: PublicKeyRef[];
    witnessKeys: PublicKeyRef[];
    authorityIncarnation: number;
    issuer: string;
    jwksUri: string;
    issuedAt: string;
};
export declare const TrustRecordSchema: GenMessage<TrustRecord>;
export type AuthorityDiscovery = Message<"hobo.fleet.AuthorityDiscovery"> & {
    issuer: string;
    jwksUri: string;
    signInProviders: string[];
};
export declare const AuthorityDiscoverySchema: GenMessage<AuthorityDiscovery>;
export type Discovery = Message<"hobo.fleet.Discovery"> & {
    tenant: string;
    issuer: string;
    natsUrls: string[];
    natsSentinelCredentials: string;
    relayUrls: string[];
    trust?: WitnessedEnvelope | undefined;
    minAgentVersion: string;
};
export declare const DiscoverySchema: GenMessage<Discovery>;
export type SignInStart = Message<"hobo.fleet.SignInStart"> & {
    provider: string;
    tenant: string;
    redirectUri: string;
    codeChallenge: string;
    dpopThumbprint: string;
    deviceFlow: boolean;
    hostName: string;
    deviceName: string;
    platform?: Platform | undefined;
};
export declare const SignInStartSchema: GenMessage<SignInStart>;
export type SignInChallenge = Message<"hobo.fleet.SignInChallenge"> & {
    state: string;
    authorizeUrl: string;
    userCode: string;
    verificationUrl: string;
    expiresAt: string;
    intervalSeconds: number;
};
export declare const SignInChallengeSchema: GenMessage<SignInChallenge>;
export type SignInComplete = Message<"hobo.fleet.SignInComplete"> & {
    state: string;
    code: string;
    codeVerifier: string;
};
export declare const SignInCompleteSchema: GenMessage<SignInComplete>;
export type PersonCredential = Message<"hobo.fleet.PersonCredential"> & {
    token: string;
    expiresAt: string;
    refreshUntil: string;
    principal: string;
    tenant: string;
    tags: string[];
};
export declare const PersonCredentialSchema: GenMessage<PersonCredential>;
export type SignInCallback = Message<"hobo.fleet.SignInCallback"> & {
    state: string;
    code: string;
    error: string;
};
export declare const SignInCallbackSchema: GenMessage<SignInCallback>;
export type SignInDeviceCode = Message<"hobo.fleet.SignInDeviceCode"> & {
    userCode: string;
};
export declare const SignInDeviceCodeSchema: GenMessage<SignInDeviceCode>;
export type ApprovalView = Message<"hobo.fleet.ApprovalView"> & {
    state: string;
    principal: string;
    hostName: string;
    deviceName: string;
    platform?: Platform | undefined;
    fingerprintWords: string[];
    deviceFlow: boolean;
    expiresAt: string;
};
export declare const ApprovalViewSchema: GenMessage<ApprovalView>;
export type ApprovalDecision = Message<"hobo.fleet.ApprovalDecision"> & {
    state: string;
    approve: boolean;
};
export declare const ApprovalDecisionSchema: GenMessage<ApprovalDecision>;
export type ApprovalResult = Message<"hobo.fleet.ApprovalResult"> & {
    redirectUri: string;
};
export declare const ApprovalResultSchema: GenMessage<ApprovalResult>;
export type SignInPoll = Message<"hobo.fleet.SignInPoll"> & {
    state: string;
};
export declare const SignInPollSchema: GenMessage<SignInPoll>;
export type SignInRefresh = Message<"hobo.fleet.SignInRefresh"> & {};
export declare const SignInRefreshSchema: GenMessage<SignInRefresh>;
export type TokenCreateRequest = Message<"hobo.fleet.TokenCreateRequest"> & {
    fleet: string;
    name: string;
    displayName: string;
    deviceClass: DeviceClass;
    roles: Role[];
    ttlSeconds: number;
};
export declare const TokenCreateRequestSchema: GenMessage<TokenCreateRequest>;
export type TokenCreateResponse = Message<"hobo.fleet.TokenCreateResponse"> & {
    token: string;
    tokenHash: string;
    expiresAt: string;
};
export declare const TokenCreateResponseSchema: GenMessage<TokenCreateResponse>;
export type BootstrapTokenRecord = Message<"hobo.fleet.BootstrapTokenRecord"> & {
    tokenHash: string;
    fleet: string;
    name: string;
    deviceClass: DeviceClass;
    roles: Role[];
    issuedBy: string;
    expiresAt: string;
    consumedBy: string;
};
export declare const BootstrapTokenRecordSchema: GenMessage<BootstrapTokenRecord>;
export type TokenList = Message<"hobo.fleet.TokenList"> & {
    tokens: BootstrapTokenRecord[];
};
export declare const TokenListSchema: GenMessage<TokenList>;
export type EnrollmentRequest = Message<"hobo.fleet.EnrollmentRequest"> & {
    tenant: string;
    fleet: string;
    name: string;
    displayName: string;
    identityJwk: string;
    keyBundle?: SignedEnvelope | undefined;
    platform?: Platform | undefined;
    region: string;
    agentVersion: string;
    deviceClass: DeviceClass;
    requestedRoles: Role[];
    proof: {
        value: string;
        case: "bootstrapToken";
    } | {
        value: string;
        case: "oidcAssertion";
    } | {
        value: string;
        case: "personToken";
    } | {
        case: undefined;
        value?: undefined;
    };
    certificateChainPem: string[];
    heldKey: boolean;
};
export declare const EnrollmentRequestSchema: GenMessage<EnrollmentRequest>;
export type DeclareRequest = Message<"hobo.fleet.DeclareRequest"> & {
    tenant: string;
    fleet: string;
    kind: MemberKind;
    name: string;
    displayName: string;
    credentialRef: string;
    endpointDigest: string;
    region: string;
};
export declare const DeclareRequestSchema: GenMessage<DeclareRequest>;
export type OverlayJoin = Message<"hobo.fleet.OverlayJoin"> & {
    provider: string;
    credential: string;
    expiresAt: string;
    tags: string[];
};
export declare const OverlayJoinSchema: GenMessage<OverlayJoin>;
export type EnrollmentResponse = Message<"hobo.fleet.EnrollmentResponse"> & {
    memberRecord?: SignedEnvelope | undefined;
    overlayJoins: OverlayJoin[];
    discovery?: Discovery | undefined;
};
export declare const EnrollmentResponseSchema: GenMessage<EnrollmentResponse>;
export type LifecycleRequest = Message<"hobo.fleet.LifecycleRequest"> & {
    reason: string;
    fleets: string[];
};
export declare const LifecycleRequestSchema: GenMessage<LifecycleRequest>;
export type MembershipRequest = Message<"hobo.fleet.MembershipRequest"> & {
    fleet: string;
    name: string;
    roles: Role[];
};
export declare const MembershipRequestSchema: GenMessage<MembershipRequest>;
export type CredentialRequest = Message<"hobo.fleet.CredentialRequest"> & {
    generation: number;
    refreshNonce: Uint8Array;
    audiences: string[];
    keyBundle?: SignedEnvelope | undefined;
    agentVersion: string;
};
export declare const CredentialRequestSchema: GenMessage<CredentialRequest>;
export type SessionTicket = Message<"hobo.fleet.SessionTicket"> & {
    ticketId: string;
    memberId: string;
    tenant: string;
    issuedAt: string;
    expiresAt: string;
    authorityIncarnation: number;
};
export declare const SessionTicketSchema: GenMessage<SessionTicket>;
export type ConnectProof = Message<"hobo.fleet.ConnectProof"> & {
    ticketId: string;
    nonce: Uint8Array;
};
export declare const ConnectProofSchema: GenMessage<ConnectProof>;
export type ConnectToken = Message<"hobo.fleet.ConnectToken"> & {
    ticket?: SignedEnvelope | undefined;
    proof?: SignedEnvelope | undefined;
};
export declare const ConnectTokenSchema: GenMessage<ConnectToken>;
export type CredentialResponse = Message<"hobo.fleet.CredentialResponse"> & {
    svid: string;
    svidExpiresAt: string;
    sessionTicket?: SignedEnvelope | undefined;
    generation: number;
    memberRecord?: SignedEnvelope | undefined;
    trust?: WitnessedEnvelope | undefined;
};
export declare const CredentialResponseSchema: GenMessage<CredentialResponse>;
export type RotationStatement = Message<"hobo.fleet.RotationStatement"> & {
    memberId: string;
    newIdentityJwk: string;
    at: string;
};
export declare const RotationStatementSchema: GenMessage<RotationStatement>;
export type KeyRotationRequest = Message<"hobo.fleet.KeyRotationRequest"> & {
    keyBundle?: SignedEnvelope | undefined;
    rotation?: SignedEnvelope | undefined;
};
export declare const KeyRotationRequestSchema: GenMessage<KeyRotationRequest>;
export type Capacity = Message<"hobo.fleet.Capacity"> & {
    freeSlots: number;
    totalSlots?: number | undefined;
    freeMemoryMb?: number | undefined;
    freeDiskMb?: number | undefined;
};
export declare const CapacitySchema: GenMessage<Capacity>;
export type UsageMeasurement = Message<"hobo.fleet.UsageMeasurement"> & {
    unit: string;
    used: number;
};
export declare const UsageMeasurementSchema: GenMessage<UsageMeasurement>;
export type ReliabilitySamples = Message<"hobo.fleet.ReliabilitySamples"> & {
    delivered: number;
    dropped: number;
};
export declare const ReliabilitySamplesSchema: GenMessage<ReliabilitySamples>;
export type Observation = Message<"hobo.fleet.Observation"> & {
    memberId: string;
    observerId: string;
    fleets: string[];
    health: Health;
    failingForMs: number;
    probeLatencyMs?: number | undefined;
    capacity?: Capacity | undefined;
    ready?: boolean | undefined;
    lagMs?: number | undefined;
    usage: UsageMeasurement[];
    labels: string[];
    platform?: Platform | undefined;
    sandboxTiers: SandboxTier[];
    agentVersion: string;
    transports: string[];
    region: string;
    bundleSequence: number;
    since: string;
    issuedAt: string;
    validUntil: string;
    refusal: Refusal;
};
export declare const ObservationSchema: GenMessage<Observation>;
export type FleetMemberView = Message<"hobo.fleet.FleetMemberView"> & {
    memberId: string;
    name: string;
    displayName: string;
    kind: MemberKind;
    state: MemberState;
    availability: Availability;
    health: Health;
    capacity?: Capacity | undefined;
    platform?: Platform | undefined;
    attestationTier: AttestationTier;
    sandboxTiers: SandboxTier[];
    reliability?: number | undefined;
    samples?: ReliabilitySamples | undefined;
    since: string;
    lastSeen: string;
    agentVersion: string;
    labels: string[];
    deviceClass: DeviceClass;
    roles: Role[];
    refusal: Refusal;
};
export declare const FleetMemberViewSchema: GenMessage<FleetMemberView>;
export type FleetCapacity = Message<"hobo.fleet.FleetCapacity"> & {
    live: number;
    healthy: number;
    totalSlots: number;
    freeSlots: number;
    freeMemoryMb?: number | undefined;
    freeDiskMb?: number | undefined;
    maxMemoryMb?: number | undefined;
};
export declare const FleetCapacitySchema: GenMessage<FleetCapacity>;
export type FleetView = Message<"hobo.fleet.FleetView"> & {
    fleet: string;
    members: FleetMemberView[];
    capacity?: FleetCapacity | undefined;
    truncated: boolean;
    asOf: string;
    notAfter: string;
};
export declare const FleetViewSchema: GenMessage<FleetView>;
export type FleetVerdict = Message<"hobo.fleet.FleetVerdict"> & {
    fleet: string;
    label: string;
    state: VerdictState;
    members: number;
    freeSlots: number;
    asOf: string;
    expiresAt: string;
};
export declare const FleetVerdictSchema: GenMessage<FleetVerdict>;
export type WorkNeeds = Message<"hobo.fleet.WorkNeeds"> & {
    memoryMb?: number | undefined;
    diskMb?: number | undefined;
    platform?: Platform | undefined;
    labels: string[];
    docker: boolean;
    minSandbox: SandboxTier;
};
export declare const WorkNeedsSchema: GenMessage<WorkNeeds>;
export type WorkSubmission = Message<"hobo.fleet.WorkSubmission"> & {
    submissionId: string;
    tenant: string;
    fleet: string;
    author: string;
    image: string;
    imageDigest: string;
    argv: string[];
    env: {
        [key: string]: string;
    };
    needs?: WorkNeeds | undefined;
    egressAllow: string[];
    submittedAt: string;
    expiresAt: string;
};
export declare const WorkSubmissionSchema: GenMessage<WorkSubmission>;
export type WorkOffer = Message<"hobo.fleet.WorkOffer"> & {
    workKey: string;
    workDigest: string;
    kind: string;
    fleet: string;
    label: string;
    needs?: WorkNeeds | undefined;
    trustClass: TrustClass;
    author: string;
    origin: WorkOrigin;
    repository: string;
    ref: string;
    workflowDigest: string;
    queuedAt: string;
    expiresAt: string;
    dispatcher: string;
    residency?: ResidencyRule | undefined;
    submission?: SignedEnvelope | undefined;
};
export declare const WorkOfferSchema: GenMessage<WorkOffer>;
export type Claim = Message<"hobo.fleet.Claim"> & {
    workDigest: string;
    fleet: string;
    memberId: string;
    dispatcher: string;
    offerExpiresAt: string;
    rank: number;
    sandboxTier: SandboxTier;
    claimedAt: string;
};
export declare const ClaimSchema: GenMessage<Claim>;
export type WorkOrder = Message<"hobo.fleet.WorkOrder"> & {
    orderId: string;
    offer?: WorkOffer | undefined;
    memberId: string;
    sandboxTier: SandboxTier;
    egressAllow: string[];
    parameters: {
        [key: string]: string;
    };
    secret?: SealedBox | undefined;
    issuedAt: string;
    expiresAt: string;
};
export declare const WorkOrderSchema: GenMessage<WorkOrder>;
export type WorkReceipt = Message<"hobo.fleet.WorkReceipt"> & {
    orderId: string;
    workDigest: string;
    memberId: string;
    status: ReceiptStatus;
    reason: string;
    at: string;
    sandboxTier: SandboxTier;
    trustClass: TrustClass;
    sandboxSeconds: number;
    outputDigest: string;
    observedWorkKey: string;
};
export declare const WorkReceiptSchema: GenMessage<WorkReceipt>;
export type WorkLogChunk = Message<"hobo.fleet.WorkLogChunk"> & {
    orderId: string;
    sequence: number;
    data: Uint8Array;
    last: boolean;
};
export declare const WorkLogChunkSchema: GenMessage<WorkLogChunk>;
export type WorkSubmissionRequest = Message<"hobo.fleet.WorkSubmissionRequest"> & {
    fleet: string;
    image: string;
    imageDigest: string;
    argv: string[];
    env: {
        [key: string]: string;
    };
    needs?: WorkNeeds | undefined;
    egressAllow: string[];
    ttlSeconds: number;
};
export declare const WorkSubmissionRequestSchema: GenMessage<WorkSubmissionRequest>;
export type WorkStatus = Message<"hobo.fleet.WorkStatus"> & {
    submissionId: string;
    workDigest: string;
    memberId: string;
    status: ReceiptStatus;
    reason: string;
    outputDigest: string;
    updatedAt: string;
};
export declare const WorkStatusSchema: GenMessage<WorkStatus>;
export type WorkLogs = Message<"hobo.fleet.WorkLogs"> & {
    chunks: WorkLogChunk[];
    complete: boolean;
};
export declare const WorkLogsSchema: GenMessage<WorkLogs>;
export type ViolationReport = Message<"hobo.fleet.ViolationReport"> & {
    kind: string;
    offer?: SignedEnvelope | undefined;
    claims: SignedEnvelope[];
};
export declare const ViolationReportSchema: GenMessage<ViolationReport>;
export type Assignment = Message<"hobo.fleet.Assignment"> & {
    epoch: bigint;
    active?: string | undefined;
    sealed: boolean;
    target?: string | undefined;
    reason: string;
    lossWindowMs?: bigint | undefined;
    decidedAtMs: bigint;
    decidedBy: string;
    members: string[];
};
export declare const AssignmentSchema: GenMessage<Assignment>;
export type AssignmentLog = Message<"hobo.fleet.AssignmentLog"> & {
    format: number;
    entries: Assignment[];
};
export declare const AssignmentLogSchema: GenMessage<AssignmentLog>;
export type SessionParty = Message<"hobo.fleet.SessionParty"> & {
    memberId: string;
    principal: string;
    transportIdentity: string;
    sealPublicKey: string;
};
export declare const SessionPartySchema: GenMessage<SessionParty>;
export type SessionRequest = Message<"hobo.fleet.SessionRequest"> & {
    peer: string;
    purpose: SessionPurpose;
    orderId: string;
    port: number;
    blobDigests: string[];
    initiator?: SessionParty | undefined;
    ttlSeconds: number;
};
export declare const SessionRequestSchema: GenMessage<SessionRequest>;
export type SessionGrant = Message<"hobo.fleet.SessionGrant"> & {
    sessionId: string;
    tenant: string;
    initiator?: SessionParty | undefined;
    acceptor?: SessionParty | undefined;
    purpose: SessionPurpose;
    orderId: string;
    port: number;
    blobDigests: string[];
    issuedAt: string;
    expiresAt: string;
};
export declare const SessionGrantSchema: GenMessage<SessionGrant>;
export type SessionClose = Message<"hobo.fleet.SessionClose"> & {
    sessionId: string;
    memberId: string;
    transport: string;
    bytesSent: bigint;
    bytesReceived: bigint;
    at: string;
};
export declare const SessionCloseSchema: GenMessage<SessionClose>;
export type MemberControl = Message<"hobo.fleet.MemberControl"> & {
    memberId: string;
    kind: ControlKind;
    reason: string;
    at: string;
};
export declare const MemberControlSchema: GenMessage<MemberControl>;
export type AuditEntry = Message<"hobo.fleet.AuditEntry"> & {
    sequence: number;
    previousHash: string;
    eventType: string;
    eventId: string;
    subject: string;
    actor: string;
    at: string;
    dataDigest: string;
    subjectSequence: number;
};
export declare const AuditEntrySchema: GenMessage<AuditEntry>;
export type AuditCheckpoint = Message<"hobo.fleet.AuditCheckpoint"> & {
    sequence: number;
    entryHash: string;
    at: string;
    authorityIncarnation: number;
};
export declare const AuditCheckpointSchema: GenMessage<AuditCheckpoint>;
export type AuditEntries = Message<"hobo.fleet.AuditEntries"> & {
    entries: AuditEntry[];
};
export declare const AuditEntriesSchema: GenMessage<AuditEntries>;
export type AuditCheckpoints = Message<"hobo.fleet.AuditCheckpoints"> & {
    checkpoints: WitnessedEnvelope[];
};
export declare const AuditCheckpointsSchema: GenMessage<AuditCheckpoints>;
export type MemberList = Message<"hobo.fleet.MemberList"> & {
    members: SignedEnvelope[];
};
export declare const MemberListSchema: GenMessage<MemberList>;
export type FleetList = Message<"hobo.fleet.FleetList"> & {
    fleets: SignedEnvelope[];
};
export declare const FleetListSchema: GenMessage<FleetList>;
export type FleetError = Message<"hobo.fleet.FleetError"> & {
    code: string;
    message: string;
    detail: {
        [key: string]: string;
    };
};
export declare const FleetErrorSchema: GenMessage<FleetError>;
export declare enum KeyAlgorithm {
    UNSPECIFIED = 0,
    ES256 = 1,
    EDDSA = 2
}
export declare const KeyAlgorithmSchema: GenEnum<KeyAlgorithm>;
export declare enum KeyPurpose {
    UNSPECIFIED = 0,
    IDENTITY = 1,
    SIGN = 2,
    SEAL = 3,
    TRANSPORT = 4,
    AUTHORITY = 5,
    WITNESS = 6
}
export declare const KeyPurposeSchema: GenEnum<KeyPurpose>;
export declare enum MemberKind {
    UNSPECIFIED = 0,
    DEVICE = 1,
    BACKEND = 2,
    TARGET = 3
}
export declare const MemberKindSchema: GenEnum<MemberKind>;
export declare enum MemberState {
    UNSPECIFIED = 0,
    PENDING = 1,
    ACTIVE = 2,
    SUSPENDED = 3,
    LOCKED = 4,
    REVOKED = 5,
    REJECTED = 6
}
export declare const MemberStateSchema: GenEnum<MemberState>;
export declare enum DeviceClass {
    UNSPECIFIED = 0,
    PERSONAL = 1,
    DEDICATED = 2,
    EPHEMERAL = 3
}
export declare const DeviceClassSchema: GenEnum<DeviceClass>;
export declare enum Role {
    UNSPECIFIED = 0,
    EXECUTOR = 1,
    DISPATCHER = 2,
    OBSERVER = 3,
    RECONCILER = 4,
    JUNCTION = 5
}
export declare const RoleSchema: GenEnum<Role>;
export declare enum AttestationTier {
    UNSPECIFIED = 0,
    T0_SOFTWARE_KEY = 1,
    T1_HELD_KEY = 2,
    T2_ORG_CERTIFIED = 3,
    T3_PLATFORM_IDENTITY = 4
}
export declare const AttestationTierSchema: GenEnum<AttestationTier>;
export declare enum SandboxTier {
    UNSPECIFIED = 0,
    S1_CONTAINER = 1,
    S2_USER_KERNEL = 2,
    S3_MICROVM = 3
}
export declare const SandboxTierSchema: GenEnum<SandboxTier>;
export declare enum TrustClass {
    UNSPECIFIED = 0,
    OWN = 1,
    ORG = 2,
    UNTRUSTED = 3
}
export declare const TrustClassSchema: GenEnum<TrustClass>;
export declare enum CoordinationMode {
    UNSPECIFIED = 0,
    MANY_ACTIVE = 1,
    ONE_ACTIVE = 2
}
export declare const CoordinationModeSchema: GenEnum<CoordinationMode>;
export declare enum ApprovalMode {
    UNSPECIFIED = 0,
    AUTO_OWNER = 1,
    SINGLE = 2,
    DUAL = 3
}
export declare const ApprovalModeSchema: GenEnum<ApprovalMode>;
export declare enum SessionPurpose {
    UNSPECIFIED = 0,
    SHELL = 1,
    FORWARD = 2,
    BLOB = 3
}
export declare const SessionPurposeSchema: GenEnum<SessionPurpose>;
export declare enum Health {
    UNSPECIFIED = 0,
    REACHABLE = 1,
    DRAINING = 2,
    PRESSURED = 3,
    UNREACHABLE = 4,
    QUOTA_EXHAUSTED = 5,
    AUTH = 6,
    UNKNOWN = 7
}
export declare const HealthSchema: GenEnum<Health>;
export declare enum Refusal {
    UNSPECIFIED = 0,
    NONE = 1,
    OWN_WORK = 2,
    PRESSURE = 3,
    STORAGE = 4,
    DRAINING = 5
}
export declare const RefusalSchema: GenEnum<Refusal>;
export declare enum Availability {
    UNSPECIFIED = 0,
    LIVE = 1,
    UNHEALTHY = 2,
    LOST = 3
}
export declare const AvailabilitySchema: GenEnum<Availability>;
export declare enum VerdictState {
    UNSPECIFIED = 0,
    OPEN = 1,
    NO_MEMBER = 2,
    NO_CAPACITY = 3,
    BUSY = 4
}
export declare const VerdictStateSchema: GenEnum<VerdictState>;
export declare enum WorkOrigin {
    UNSPECIFIED = 0,
    INTERNAL = 1,
    FORK = 2,
    UNKNOWN = 3
}
export declare const WorkOriginSchema: GenEnum<WorkOrigin>;
export declare enum ReceiptStatus {
    UNSPECIFIED = 0,
    STARTED = 1,
    SUCCEEDED = 2,
    FAILED = 3,
    CANCELLED = 4,
    ABANDONED = 5,
    REFUSED = 6
}
export declare const ReceiptStatusSchema: GenEnum<ReceiptStatus>;
export declare enum ControlKind {
    UNSPECIFIED = 0,
    DRAIN = 1,
    REFRESH_NOW = 2,
    REVOKED = 3,
    UPDATE_REQUIRED = 4
}
export declare const ControlKindSchema: GenEnum<ControlKind>;
export declare const TRUST_RECORD_CONTEXT = "hobo-fleet/trust-record/v1";
export declare const KEY_BUNDLE_CONTEXT = "hobo-fleet/key-bundle/v1";
export declare const ROTATION_CONTEXT = "hobo-fleet/rotation/v1";
export declare const MEMBER_RECORD_CONTEXT = "hobo-fleet/member-record/v1";
export declare const FLEET_RECORD_CONTEXT = "hobo-fleet/fleet-record/v1";
export declare const FLEET_VIEW_CONTEXT = "hobo-fleet/fleet-view/v1";
export declare const SESSION_TICKET_CONTEXT = "hobo-fleet/session-ticket/v1";
export declare const SESSION_GRANT_CONTEXT = "hobo-fleet/session-grant/v1";
export declare const WORK_SUBMISSION_CONTEXT = "hobo-fleet/work-submission/v1";
export declare const CONTROL_CONTEXT = "hobo-fleet/control/v1";
export declare const AUDIT_CHECKPOINT_CONTEXT = "hobo-fleet/audit-checkpoint/v1";
export declare const NATS_CONNECT_CONTEXT = "hobo-fleet/nats-connect/v1";
export declare const OBSERVATION_CONTEXT = "hobo-fleet/observation/v1";
export declare const CLAIM_CONTEXT = "hobo-fleet/claim/v1";
export declare const RECEIPT_CONTEXT = "hobo-fleet/receipt/v1";
export declare const LOG_CONTEXT = "hobo-fleet/log/v1";
export declare const SESSION_CLOSE_CONTEXT = "hobo-fleet/session-close/v1";
export declare const OFFER_CONTEXT = "hobo-fleet/offer/v1";
export declare const ORDER_CONTEXT = "hobo-fleet/order/v1";
export declare const HOST_ATTESTATION_CONTEXT = "hobo-fleet/host-attestation/v1";
export declare const ORDER_SECRET_CONTEXT = "hobo-fleet/order-secret/v1";
export declare const P2P_ENDPOINT_KEY_CONTEXT = "hobo-fleet/p2p-endpoint-key/v1";
export declare const FLEET_CONTEXTS: readonly [
    "hobo-fleet/trust-record/v1",
    "hobo-fleet/key-bundle/v1",
    "hobo-fleet/rotation/v1",
    "hobo-fleet/member-record/v1",
    "hobo-fleet/fleet-record/v1",
    "hobo-fleet/fleet-view/v1",
    "hobo-fleet/session-ticket/v1",
    "hobo-fleet/session-grant/v1",
    "hobo-fleet/work-submission/v1",
    "hobo-fleet/control/v1",
    "hobo-fleet/audit-checkpoint/v1",
    "hobo-fleet/nats-connect/v1",
    "hobo-fleet/observation/v1",
    "hobo-fleet/claim/v1",
    "hobo-fleet/receipt/v1",
    "hobo-fleet/log/v1",
    "hobo-fleet/session-close/v1",
    "hobo-fleet/offer/v1",
    "hobo-fleet/order/v1",
    "hobo-fleet/host-attestation/v1",
    "hobo-fleet/order-secret/v1"
];
export declare const FLEET_ERROR_CODES: readonly [
    "invalid-request",
    "unauthenticated",
    "proof-invalid",
    "proof-replayed",
    "forbidden",
    "token-invalid",
    "token-used",
    "token-expired",
    "fleet-unknown",
    "member-unknown",
    "work-unknown",
    "fleet-policy",
    "quota-exceeded",
    "attestation-insufficient",
    "key-known",
    "approval-pending",
    "member-suspended",
    "member-locked",
    "member-revoked",
    "generation-mismatch",
    "incarnation-stale",
    "agent-outdated",
    "conflict",
    "residency-denied",
    "evidence-invalid",
    "sandbox-inadequate",
    "order-invalid",
    "assignment-mismatch",
    "session-denied",
    "no-majority",
    "undecided",
    "sign-in-pending",
    "name-taken",
    "unavailable"
];
export type FleetErrorCode = (typeof FLEET_ERROR_CODES)[number];
export declare const FLEET_ERROR_HTTP_STATUS: {
    readonly "invalid-request": 400;
    readonly unauthenticated: 401;
    readonly "proof-invalid": 401;
    readonly "proof-replayed": 401;
    readonly forbidden: 403;
    readonly "token-invalid": 401;
    readonly "token-used": 409;
    readonly "token-expired": 410;
    readonly "fleet-unknown": 404;
    readonly "member-unknown": 404;
    readonly "work-unknown": 404;
    readonly "fleet-policy": 403;
    readonly "quota-exceeded": 429;
    readonly "attestation-insufficient": 403;
    readonly "key-known": 409;
    readonly "approval-pending": 409;
    readonly "member-suspended": 403;
    readonly "member-locked": 423;
    readonly "member-revoked": 410;
    readonly "generation-mismatch": 423;
    readonly "incarnation-stale": 401;
    readonly "agent-outdated": 426;
    readonly conflict: 409;
    readonly "residency-denied": 403;
    readonly "evidence-invalid": 400;
    readonly "sandbox-inadequate": undefined;
    readonly "order-invalid": undefined;
    readonly "assignment-mismatch": undefined;
    readonly "session-denied": undefined;
    readonly "no-majority": undefined;
    readonly undecided: undefined;
    readonly "sign-in-pending": 428;
    readonly "name-taken": 409;
    readonly unavailable: 503;
};
export declare class FleetParseError extends Error {
    readonly code: FleetErrorCode;
    readonly field: string;
    constructor(field: string, message: string);
}
export declare class FleetNotImplemented extends Error {
    readonly entryPoint: string;
    constructor(entryPoint: string);
}
export declare const FLEET_TOKEN_EVENTS: readonly [
    "fleet.TokenIssued",
    "fleet.TokenConsumed",
    "fleet.TokenRevoked"
];
export declare const FLEET_THUMBPRINT_EVENTS: readonly [
    "fleet.ThumbprintBound"
];
export declare const FLEET_MEMBER_EVENTS: readonly [
    "fleet.EnrollmentRequested",
    "fleet.MemberDeclared",
    "fleet.KeyApproved",
    "fleet.EnrollmentAccepted",
    "fleet.EnrollmentRejected",
    "fleet.MemberActivated",
    "fleet.MembershipAssigned",
    "fleet.CredentialsIssued",
    "fleet.KeysRotated",
    "fleet.IdentityKeyRotated",
    "fleet.MemberSuspended",
    "fleet.MemberResumed",
    "fleet.MemberLocked",
    "fleet.MemberUnlocked",
    "fleet.MemberRevoked",
    "fleet.ViolationReported"
];
export declare const FLEET_FLEET_EVENTS: readonly [
    "fleet.FleetDefined",
    "fleet.FleetPolicyChanged"
];
export declare const FLEET_SIGN_IN_EVENTS: readonly [
    "fleet.SignInStarted",
    "fleet.SignInAuthenticated",
    "fleet.SignInApproved",
    "fleet.SignInCompleted"
];
export declare const FLEET_PERSON_EVENTS: readonly [
    "fleet.PersonSignedIn"
];
export declare const FLEET_SESSION_EVENTS: readonly [
    "fleet.SessionGranted",
    "fleet.SessionClosed"
];
export declare const FLEET_WORK_EVENTS: readonly [
    "fleet.WorkSubmitted",
    "fleet.WorkOffered",
    "fleet.WorkClaimed",
    "fleet.WorkOrdered",
    "fleet.WorkStarted",
    "fleet.WorkSucceeded",
    "fleet.WorkFailed",
    "fleet.WorkCancelled",
    "fleet.WorkAbandoned",
    "fleet.WorkRefused"
];
export declare const FLEET_TRUST_EVENTS: readonly [
    "fleet.TrustRotated"
];
export declare const FLEET_AUDIT_EVENTS: readonly [
    "fleet.AuditCheckpointed"
];
export declare const FLEET_EVENT_TYPES: readonly [
    "fleet.TokenIssued",
    "fleet.TokenConsumed",
    "fleet.TokenRevoked",
    "fleet.ThumbprintBound",
    "fleet.EnrollmentRequested",
    "fleet.MemberDeclared",
    "fleet.KeyApproved",
    "fleet.EnrollmentAccepted",
    "fleet.EnrollmentRejected",
    "fleet.MemberActivated",
    "fleet.MembershipAssigned",
    "fleet.CredentialsIssued",
    "fleet.KeysRotated",
    "fleet.IdentityKeyRotated",
    "fleet.MemberSuspended",
    "fleet.MemberResumed",
    "fleet.MemberLocked",
    "fleet.MemberUnlocked",
    "fleet.MemberRevoked",
    "fleet.ViolationReported",
    "fleet.FleetDefined",
    "fleet.FleetPolicyChanged",
    "fleet.SignInStarted",
    "fleet.SignInAuthenticated",
    "fleet.SignInApproved",
    "fleet.SignInCompleted",
    "fleet.PersonSignedIn",
    "fleet.SessionGranted",
    "fleet.SessionClosed",
    "fleet.WorkSubmitted",
    "fleet.WorkOffered",
    "fleet.WorkClaimed",
    "fleet.WorkOrdered",
    "fleet.WorkStarted",
    "fleet.WorkSucceeded",
    "fleet.WorkFailed",
    "fleet.WorkCancelled",
    "fleet.WorkAbandoned",
    "fleet.WorkRefused",
    "fleet.TrustRotated",
    "fleet.AuditCheckpointed"
];
export declare const FLEET_LOG_EVENTS: readonly [
    "hobo_fleet_token_issued",
    "hobo_fleet_token_consumed",
    "hobo_fleet_token_revoked",
    "hobo_fleet_thumbprint_bound",
    "hobo_fleet_enrollment_requested",
    "hobo_fleet_member_declared",
    "hobo_fleet_key_approved",
    "hobo_fleet_enrollment_accepted",
    "hobo_fleet_enrollment_rejected",
    "hobo_fleet_member_activated",
    "hobo_fleet_membership_assigned",
    "hobo_fleet_credentials_issued",
    "hobo_fleet_keys_rotated",
    "hobo_fleet_identity_key_rotated",
    "hobo_fleet_member_suspended",
    "hobo_fleet_member_resumed",
    "hobo_fleet_member_locked",
    "hobo_fleet_member_unlocked",
    "hobo_fleet_member_revoked",
    "hobo_fleet_violation_reported",
    "hobo_fleet_fleet_defined",
    "hobo_fleet_fleet_policy_changed",
    "hobo_fleet_sign_in_started",
    "hobo_fleet_sign_in_authenticated",
    "hobo_fleet_sign_in_approved",
    "hobo_fleet_sign_in_completed",
    "hobo_fleet_person_signed_in",
    "hobo_fleet_session_granted",
    "hobo_fleet_session_closed",
    "hobo_fleet_work_submitted",
    "hobo_fleet_work_offered",
    "hobo_fleet_work_claimed",
    "hobo_fleet_work_ordered",
    "hobo_fleet_work_started",
    "hobo_fleet_work_succeeded",
    "hobo_fleet_work_failed",
    "hobo_fleet_work_cancelled",
    "hobo_fleet_work_abandoned",
    "hobo_fleet_work_refused",
    "hobo_fleet_trust_rotated",
    "hobo_fleet_audit_checkpointed",
    "hobo_fleet_bus_status",
    "hobo_fleet_observation_rejected",
    "hobo_fleet_offer_unfit",
    "hobo_fleet_claims_unreachable",
    "hobo_fleet_claim_discarded",
    "hobo_fleet_capacity",
    "hobo_fleet_capacity_exhausted",
    "hobo_fleet_capacity_restored",
    "hobo_fleet_callout_refused",
    "hobo_fleet_transport_selected",
    "hobo_fleet_sandbox_unavailable",
    "hobo_fleet_update_required",
    "hobo_fleet_clock_skew",
    "hobo_fleet_assignment_tick",
    "hobo_fleet_assignment_sealed_too_long",
    "hobo_fleet_witness_lag",
    "hobo_fleet_witness_refused",
    "hobo_fleet_egress_refused"
];
export type FleetEventType = (typeof FLEET_EVENT_TYPES)[number];
export declare const POLICY_DECIDED_EVENT = "policy.Decided";
export declare const FLEET_TRUST_STREAM = "fleet-trust";
export declare const FLEET_AUDIT_STREAM = "fleet-audit";
export declare function parseMemberId(value: string, field?: string): MemberId;
export declare function parseFleetId(value: string, field?: string): FleetId;
export declare function parseMemberName(value: string, field?: string): MemberName;
export declare function parseWorkDigest(value: string, field?: string): WorkDigest;
export declare function parseKeyId(value: string, field?: string): KeyId;
export type MemberId = string & {
    readonly __brand: "MemberId";
};
export type FleetId = string & {
    readonly __brand: "FleetId";
};
export type MemberName = string & {
    readonly __brand: "MemberName";
};
export type WorkDigest = string & {
    readonly __brand: "WorkDigest";
};
export type KeyId = string & {
    readonly __brand: "KeyId";
};
export type OverlayProvider = string;
export type Outcome<T> = Readonly<{
    ok: true;
    value: T;
} | {
    ok: false;
    error: FleetFailure;
}>;
export type FleetFailure = Readonly<{
    code: FleetErrorCode;
    message: string;
    detail?: Readonly<Record<string, string>>;
}>;
export type FleetLogEvent = (typeof FLEET_LOG_EVENTS)[number];
export type FleetLog = (event: FleetLogEvent, fields: Readonly<Record<string, string | number | boolean>>) => void;
export type FleetContext = (typeof FLEET_CONTEXTS)[number];
export type PublicJwk = Readonly<{
    kty: "EC";
    crv: "P-256";
    x: string;
    y: string;
} | {
    kty: "OKP";
    crv: "Ed25519";
    x: string;
}>;
export type Clock = () => number;
export interface Subscription {
    stop(): Promise<void>;
}
export type FleetEventStore = EventStore & Readonly<{
    readAll(options?: Readonly<{
        after?: EventPosition;
        limit?: number;
    }>): AsyncIterable<PositionedEvent>;
}>;
export type BusStart = "start" | "new" | Readonly<{
    after: number;
}>;
export interface Signer {
    readonly keyId: KeyId;
    readonly algorithm: KeyAlgorithm;
    sign(bytes: Uint8Array): Promise<Uint8Array>;
}
export type DeviceKeys = Readonly<{
    memberId: MemberId;
    identityJwk: string;
    identity: Signer;
    sign: Signer;
    signPublicKey: string;
    sealPublicKey: string;
    openSealed(box: SealedBox, context: string, associatedData: Uint8Array): Promise<Uint8Array>;
    agree(peerSealPublicKey: string): Promise<Uint8Array>;
    heldKey: boolean;
}>;
export type AgentState = Readonly<{
    generation: number;
    pendingRefreshNonce: Uint8Array | undefined;
    trust: WitnessedEnvelope | undefined;
    lastSequence: Readonly<Record<string, number>>;
    seenOrderIds: readonly string[];
    pendingReceipts: readonly SignedEnvelope[];
}>;
export interface KeyStore {
    open(): Promise<DeviceKeys>;
    readState(): Promise<AgentState>;
    writeState(next: AgentState): Promise<void>;
    rotateOperational(): Promise<DeviceKeys>;
    destroy(): Promise<void>;
}
export interface RegistryView {
    member(id: MemberId): Promise<MemberRecord | undefined>;
    fleet(id: FleetId): Promise<FleetRecord | undefined>;
    membersOf(id: FleetId): Promise<readonly MemberRecord[]>;
    fleets(): Promise<readonly FleetRecord[]>;
    members(): Promise<readonly MemberRecord[]>;
    view(id: FleetId): Promise<FleetView | undefined>;
    trust(): TrustRecord;
    trustEnvelope(): WitnessedEnvelope | undefined;
    caughtUp(): Promise<void>;
}
export interface RegistryPublisher {
    putMember(record: SignedEnvelope, id: MemberId): Promise<void>;
    putFleet(record: SignedEnvelope, id: FleetId): Promise<void>;
    putView(view: SignedEnvelope, id: FleetId): Promise<void>;
    putTrust(trust: WitnessedEnvelope): Promise<void>;
}
export type VerifiedToken = Readonly<{
    kind: "member";
    memberId: MemberId;
    tenant: TenantId;
    jkt: string;
    expiresAtMs: number;
} | {
    kind: "person";
    principal: PrincipalRef;
    tenant: TenantId;
    tags: readonly string[];
    jkt: string;
    expiresAtMs: number;
} | {
    kind: "account";
    principal: PrincipalRef;
    tenant: TenantId;
    scopes: readonly string[];
} | {
    kind: "workload";
    issuer: string;
    subject: string;
    repository: string;
    tenant: TenantId;
    expiresAtMs: number;
}>;
export interface CredentialIssuer {
    issueMember(input: Readonly<{
        member: MemberRecord;
        audiences: readonly string[];
        jkt: string;
        ttlMs: number;
    }>): Promise<Readonly<{
        token: string;
        expiresAtMs: number;
    }>>;
    issuePerson(input: Readonly<{
        principal: PrincipalRef;
        tenant: TenantId;
        tags: readonly string[];
        jkt: string;
        ttlMs: number;
    }>): Promise<Readonly<{
        token: string;
        expiresAtMs: number;
    }>>;
    verify(token: string, audience: string, nowMs: number): Outcome<VerifiedToken>;
    jwks(): string;
}
export interface PrincipalDirectory {
    tenantsOf(principal: PrincipalRef, claims: Readonly<Record<string, string>>): Promise<readonly Readonly<{
        tenant: TenantId;
        tags: readonly string[];
        aliases: readonly string[];
    }>[]>;
}
export interface AccountCredentialVerifier {
    verify(bearer: string): Promise<Outcome<Readonly<{
        principal: PrincipalRef;
        tenant: TenantId;
        scopes: readonly string[];
    }>>>;
}
export type SignInProviderFactory = (options: Readonly<{
    clientId: string;
    issuer: string;
    scopes?: readonly string[] | undefined;
    principalClaim?: string | undefined;
    apiBase?: string | undefined;
    webBase?: string | undefined;
    clientSecret?: (() => Promise<string>) | undefined;
    fetch: typeof fetch;
    now: Clock;
}>) => SignInProvider;
export interface SignInProvider {
    readonly id: string;
    begin(input: Readonly<{
        state: string;
        redirectUri: string;
        codeChallenge: string;
    }>): Promise<Readonly<{
        url: string;
    }>>;
    complete(input: Readonly<{
        code: string;
        state: string;
        redirectUri: string;
        codeVerifier: string;
    }>): Promise<Outcome<Readonly<{
        principal: PrincipalRef;
        claims: Readonly<Record<string, string>>;
    }>>>;
}
export interface IdentityAssertionVerifier {
    verifyOidc(assertion: string, expectedAudience: string): Promise<Outcome<Readonly<{
        issuer: string;
        subject: string;
        tokenId: string;
        claims: Readonly<Record<string, string>>;
    }>>>;
    verifyCertificateChain(input: Readonly<{
        chainPem: readonly string[];
        identityJwk: string;
        rootsPem: readonly string[];
        nowMs: number;
    }>): Outcome<Readonly<{
        digest: string;
    }>>;
}
export interface OverlayCredentialMinter {
    readonly provider: string;
    mint(input: Readonly<{
        tenant: TenantId;
        memberId: MemberId;
        tags: readonly string[];
        ttlMs: number;
    }>): Promise<Outcome<OverlayJoin>>;
}
export interface ReplayStore {
    firstUse(scope: string, id: string, expiresAtMs: number): Promise<boolean>;
}
export interface PolicyDecisionRecorder {
    toEvent(request: PolicyRequest, decision: PolicyDecision): EventInput;
}
export interface AuditLog {
    append(entry: AuditEntry): Promise<void>;
    appendCheckpoint(checkpoint: SignedEnvelope): Promise<void>;
    entries(fromSequence: number, toSequence: number): Promise<readonly AuditEntry[]>;
    onWitnessed(handler: (checkpoint: WitnessedEnvelope) => Promise<void>): Subscription;
    onCheckpoint?(handler: (checkpoint: SignedEnvelope) => Promise<void>): Subscription;
    proposeTrust(record: SignedEnvelope): Promise<void>;
    onTrustProposed(handler: (record: SignedEnvelope) => Promise<void>): Subscription;
    onTrustWitnessed(handler: (trust: WitnessedEnvelope) => Promise<void>): Subscription;
}
export type KeyedEnvelope = Readonly<{
    observerId: MemberId;
    memberId: MemberId;
    envelope: SignedEnvelope;
}>;
export interface ObservationBoard {
    publish(observation: SignedEnvelope, observer: MemberId, member: MemberId): Promise<void>;
    read(limit: number): Promise<Readonly<{
        observations: readonly KeyedEnvelope[];
        capped: boolean;
    }>>;
}
export interface ClaimLedger {
    claim(claim: SignedEnvelope, fleet: FleetId, digest: WorkDigest): Promise<"claimed" | "held">;
    holder(fleet: FleetId, digest: WorkDigest): Promise<SignedEnvelope | undefined>;
    subscribe(fleets: readonly FleetId[], from: BusStart, handler: (claim: SignedEnvelope, fleet: FleetId, digest: WorkDigest, sequence: number) => Promise<void>): Subscription;
    remove(fleet: FleetId, digest: WorkDigest): Promise<void>;
}
export interface OfferFeed {
    publish(offer: SignedEnvelope, fleet: FleetId): Promise<void>;
    subscribe(fleets: readonly FleetId[], from: BusStart, handler: (offer: SignedEnvelope, sequence: number) => Promise<void>): Subscription;
}
export interface SubmissionFeed {
    publish(submission: SignedEnvelope, fleet: FleetId): Promise<void>;
    subscribe(fleets: readonly FleetId[], from: BusStart, handler: (submission: SignedEnvelope, sequence: number) => Promise<void>): Subscription;
}
export interface OrderChannel {
    deliver(order: SignedEnvelope, to: MemberId): Promise<void>;
    subscribe(self: MemberId, from: BusStart, handler: (order: SignedEnvelope, sequence: number) => Promise<void>): Subscription;
    observeAll(from: BusStart, handler: (order: SignedEnvelope, to: MemberId, sequence: number) => Promise<void>): Subscription;
}
export interface EventChannel {
    publish(event: SignedEnvelope, from: MemberId, kind: string): Promise<void>;
    subscribe(kinds: readonly string[], from: BusStart, handler: (event: SignedEnvelope, member: MemberId, kind: string, sequence: number) => Promise<void>): Subscription;
}
export interface ControlChannel {
    send(control: SignedEnvelope, to: MemberId): Promise<void>;
    subscribe(self: MemberId, from: BusStart, handler: (control: SignedEnvelope, sequence: number) => Promise<void>): Subscription;
}
export interface RelayChannel {
    send(to: MemberId, sessionId: string, frame: Uint8Array): Promise<void>;
    subscribe(self: MemberId, handler: (sessionId: string, frame: Uint8Array) => Promise<void>): Subscription;
}
export type FleetBus = Readonly<{
    registry: RegistryView;
    observations: ObservationBoard;
    claims: ClaimLedger;
    offers: OfferFeed;
    submissions: SubmissionFeed;
    orders: OrderChannel;
    events: EventChannel;
    control: ControlChannel;
    relay: RelayChannel;
    status(): "connected" | "disconnected" | "closed";
    close(): Promise<void>;
}>;
export type AuthorityBus = FleetBus & Readonly<{
    publisher: RegistryPublisher;
    audit: AuditLog;
    replay: ReplayStore;
}>;
export interface FleetBusConnector {
    connect(input: Readonly<{
        discovery: Discovery;
        keys: DeviceKeys;
        trust: WitnessedEnvelope;
        ticket: () => Promise<SignedEnvelope>;
        resumeFrom: Readonly<Record<string, number>>;
        log: FleetLog;
    }>): Promise<FleetBus>;
}
export type UpstreamWork = Readonly<{
    workKey: string;
    label: string;
    needs: WorkNeeds;
    author: string;
    origin: WorkOrigin;
    repository: string;
    ref: string;
    workflowDigest: string;
    queuedAtMs: number;
    submission?: SignedEnvelope;
}>;
export interface WorkSource {
    readonly kind: string;
    poll(fleet: FleetRecord): Promise<readonly UpstreamWork[]>;
    prepare(offer: WorkOffer, claimant: MemberRecord): Promise<Outcome<Readonly<{
        parameters: Readonly<Record<string, string>>;
        secret: Uint8Array;
        egressAllow: readonly string[];
    }>>>;
    stillWanted(offer: WorkOffer): Promise<boolean>;
}
export type ObservedAssignment = Readonly<{
    workKey: string;
    repository: string;
    ref: string;
    author: string;
    origin: WorkOrigin;
}>;
export interface WorkRunner {
    readonly kind: string;
    run(input: Readonly<{
        order: WorkOrder;
        secret: Uint8Array;
        sandbox: Sandbox;
        signal: AbortSignal;
        onLog(chunk: Uint8Array): void;
        log: FleetLog;
    }>): Promise<Readonly<{
        status: ReceiptStatus;
        reason: string;
        outputDigest: string;
        observedWorkKey: string;
    }>>;
}
export interface SandboxDriver {
    readonly tier: SandboxTier;
    available(): Promise<Outcome<Readonly<{
        providesDocker: boolean;
    }>>>;
    create(input: Readonly<{
        orderId: string;
        image: string;
        limits: Readonly<{
            memoryMb: number;
            cpus: number;
            pids: number;
            diskMb: number;
        }>;
        egressProxyUrl: string;
        readOnlyMounts: readonly Readonly<{
            source: string;
            target: string;
        }>[];
        hostDocker: boolean;
        fence: (observed: ObservedAssignment) => Promise<boolean>;
    }>): Promise<Sandbox>;
}
export interface Sandbox {
    readonly id: string;
    readonly tier: SandboxTier;
    readonly controlUrl: string;
    exec(input: Readonly<{
        argv: readonly string[];
        env: Readonly<Record<string, string>>;
        stdin?: Uint8Array;
        signal: AbortSignal;
        onOutput(chunk: Uint8Array): void;
    }>): Promise<Readonly<{
        exitCode: number;
    }>>;
    writeSecret(path: string, bytes: Uint8Array): Promise<void>;
    destroy(): Promise<void>;
}
export interface EgressProxyFactory {
    open(allow: readonly string[]): Promise<Readonly<{
        url: string;
        close(): Promise<void>;
    }>>;
}
export type HostSignals = Readonly<{
    freeInodes?: number;
    psiMemorySome?: number;
    psiMemoryFull?: number;
}>;
export interface CapacitySource {
    read(): Promise<Readonly<{
        capacity: Capacity;
        health: Health;
        labels: readonly string[];
        hostSignals?: HostSignals;
    }>>;
}
export type FailureClassifier = (error: Error | undefined) => Health;
export type AssignmentEntry = Readonly<{
    epoch: number;
    active: MemberName | undefined;
    sealed: boolean;
    target: MemberName | undefined;
    reason: string;
    lossWindowMs: number | undefined;
    decidedAtMs: number;
    decidedBy: string;
    members: readonly MemberName[] | undefined;
}>;
export type AssignmentValue = Readonly<{
    active: MemberName | undefined;
    sealed: boolean;
    target: MemberName | undefined;
    reason: string;
    lossWindowMs: number | undefined;
}>;
export type AssignmentAcceptOutcome = "accepted" | "duplicate" | "conflict" | "gap" | "busy";
export type AssignmentReplica = Readonly<{
    id: MemberName;
    read(limit?: number): Promise<readonly AssignmentEntry[]>;
    accept(entry: AssignmentEntry): Promise<AssignmentAcceptOutcome>;
    refresh?(): Promise<boolean>;
    seed?(entry: AssignmentEntry): Promise<"seeded" | "not-empty">;
}>;
export type AssignmentRegister = Readonly<{
    replicas: readonly AssignmentReplica[];
    classify?: FailureClassifier;
    earlyCurrent?: (resolution: Extract<AssignmentResolution, {
        status: "current";
    }>, replies: readonly AssignmentReply[]) => boolean;
    stopAfterMajority?: boolean;
}>;
export type AssignmentReply = Readonly<{
    replica: MemberName;
    rows: readonly AssignmentEntry[];
} | {
    replica: MemberName;
    failure: Health;
}>;
export type AssignmentContender = Readonly<{
    assignment: AssignmentEntry;
    holders: readonly MemberName[];
}>;
export type AssignmentResolution = Readonly<{
    status: "current";
    assignment: AssignmentEntry;
    holders: readonly MemberName[];
    behind: readonly MemberName[];
    silent: readonly MemberName[];
} | {
    status: "empty";
    silent: readonly MemberName[];
} | {
    status: "undecided";
    epoch: number;
    contenders: readonly AssignmentContender[];
    silent: readonly MemberName[];
} | {
    status: "no-majority";
    answered: number;
    required: number;
    silent: readonly MemberName[];
}>;
export type AssignmentProposalOutcome = Readonly<{
    status: "decided" | "undecided";
    assignment: AssignmentEntry;
    holders: readonly MemberName[];
} | {
    status: "stale" | "unavailable";
    resolution: AssignmentResolution;
} | {
    status: "refused";
    replica: MemberName;
    outcome: AssignmentAcceptOutcome | "silent" | "not-a-member";
}>;
export type AssignmentProposal = Readonly<{
    expectedEpoch: number;
    value: AssignmentValue;
    decidedBy: string;
    nowMs: number;
}>;
export type AssignmentOverride = Readonly<{
    value: AssignmentValue;
    decidedBy: string;
    nowMs: number;
}>;
export type RejoinOutcome = Readonly<{
    replica: MemberName;
    outcome: "seeded" | "not-empty" | "unproven" | "silent";
}>;
export type EphemeralAssignmentReplica = AssignmentReplica & Readonly<{
    key: EphemeralKey;
    refresh(): Promise<boolean>;
    seed(entry: AssignmentEntry): Promise<"seeded" | "not-empty">;
}>;
export type EphemeralAssignmentReplicaOptions = Readonly<{
    key?: string;
    ttlMs?: number;
    maxEntries?: number;
}>;
export type NamedObservation = Readonly<{
    name: MemberName;
    observation: Observation;
}>;
export type EligibleMember = Readonly<{
    name: MemberName;
    eligible: boolean;
    reasons: readonly string[];
}>;
export type OneActiveAction = Readonly<{
    action: "keep" | "hold";
    reasons: readonly string[];
} | {
    action: "switch" | "failover";
    target: MemberName;
    lossWindowMs: number | undefined;
    reasons: readonly string[];
}>;
export type OneActiveTick = Readonly<{
    action: "single" | "bootstrap" | "activate" | "sealed-waiting" | "reseal" | "keep" | "hold" | "switch" | "failover" | "no-majority" | "undecided" | "membership";
    epoch: number;
    active: MemberName | undefined;
    target: MemberName | undefined;
    reasons: readonly string[];
    route?: OneActiveAction;
}>;
export type OneActiveDeps = Readonly<{
    fleet: FleetRecord;
    registry: RegistryView;
    register: AssignmentRegister;
    observe(member: MemberRecord): Promise<Observation>;
    chooseAction(input: Readonly<{
        assignment: AssignmentEntry;
        members: readonly MemberName[];
        observations: readonly NamedObservation[];
        eligibility: readonly EligibleMember[];
        nowMs: number;
    }>): Promise<OneActiveAction>;
    scheduleActivation(epoch: number, afterMs: number): Promise<void>;
    decidedBy: string;
    sealWaitMs: number;
    viewTtlMs: number;
    refusedTtlMs: number;
    now: Clock;
    log: FleetLog;
}>;
export type TransportKind = "p2p" | "overlay" | "bus-relay";
export interface FleetStream {
    readonly peer: string;
    read(): AsyncIterable<Uint8Array>;
    write(chunk: Uint8Array): Promise<void>;
    close(): Promise<Readonly<{
        bytesSent: number;
        bytesReceived: number;
    }>>;
}
export interface FleetTransport {
    readonly kind: TransportKind;
    start(keys: DeviceKeys): Promise<Readonly<{
        transportIdentity: string;
    }>>;
    dial(input: Readonly<{
        grant: SignedEnvelope;
        signal: AbortSignal;
    }>): Promise<Outcome<FleetStream>>;
    accept(authorise: (peer: string, grant: SignedEnvelope) => Promise<boolean>, handler: (stream: FleetStream, grant: SessionGrant) => Promise<void>): Subscription;
    stop(): Promise<void>;
}
export type AuthorityDeps = Readonly<{
    tenant: TenantId;
    store: FleetEventStore;
    bus: AuthorityBus;
    policy: PolicyEngine;
    decisions: PolicyDecisionRecorder;
    issuer: CredentialIssuer;
    directory: PrincipalDirectory;
    accounts: AccountCredentialVerifier;
    signIn: readonly SignInProvider[];
    assertions: IdentityAssertionVerifier;
    recordSigner: Signer;
    metering: MeteringBus;
    overlayMinters: readonly OverlayCredentialMinter[];
    incarnation: number;
    now: Clock;
    log: FleetLog;
    discovery: Readonly<{
        issuer: string;
        natsUrls: readonly string[];
        natsSentinelCredentials: string;
        relayUrls: readonly string[];
        minAgentVersion: string;
    }>;
}>;
export type AgentDeps = Readonly<{
    keys: KeyStore;
    authorityUrl: string;
    tenant: TenantId;
    connector: FleetBusConnector;
    capacity: CapacitySource;
    runners: readonly WorkRunner[];
    sources: readonly WorkSource[];
    sandboxes: readonly SandboxDriver[];
    egress: EgressProxyFactory;
    transports: readonly FleetTransport[];
    agentVersion: string;
    now: Clock;
    log: FleetLog;
    fetch: typeof fetch;
    sponsored?: readonly Readonly<{
        memberId: MemberId;
        observe(): Promise<Observation>;
    }>[];
}>;
export type FleetApi = {
    authorityDiscovery: [
        Empty,
        AuthorityDiscovery
    ];
    discovery: [
        Readonly<{
            tenant: TenantId;
        }>,
        Discovery
    ];
    jwks: [
        Empty,
        Readonly<{
            jwks: string;
        }>
    ];
    signInStart: [
        SignInStart,
        SignInChallenge
    ];
    signInCallback: [
        SignInCallback,
        ApprovalView
    ];
    signInDevice: [
        SignInDeviceCode,
        SignInChallenge
    ];
    approval: [
        ById<"state">,
        ApprovalView
    ];
    approve: [
        ApprovalDecision,
        ApprovalResult
    ];
    signInComplete: [
        SignInComplete,
        PersonCredential
    ];
    signInPoll: [
        SignInPoll,
        PersonCredential
    ];
    signInRefresh: [
        SignInRefresh,
        PersonCredential
    ];
    issueToken: [
        TokenCreateRequest,
        TokenCreateResponse
    ];
    listTokens: [
        Empty,
        TokenList
    ];
    revokeToken: [
        ById<"tokenHash">,
        TokenList
    ];
    enroll: [
        EnrollmentRequest,
        EnrollmentResponse
    ];
    declare: [
        DeclareRequest,
        EnrollmentResponse
    ];
    approveKey: [
        ById<"memberId", {
            request: LifecycleRequest;
        }>,
        SignedEnvelope
    ];
    accept: [
        ById<"memberId", {
            request: LifecycleRequest;
        }>,
        SignedEnvelope
    ];
    reject: [
        ById<"memberId", {
            request: LifecycleRequest;
        }>,
        SignedEnvelope
    ];
    suspend: [
        ById<"memberId", {
            request: LifecycleRequest;
        }>,
        SignedEnvelope
    ];
    resume: [
        ById<"memberId", {
            request: LifecycleRequest;
        }>,
        SignedEnvelope
    ];
    unlock: [
        ById<"memberId", {
            request: LifecycleRequest;
        }>,
        SignedEnvelope
    ];
    revoke: [
        ById<"memberId", {
            request: LifecycleRequest;
        }>,
        SignedEnvelope
    ];
    assign: [
        ById<"memberId", {
            request: MembershipRequest;
        }>,
        SignedEnvelope
    ];
    credentials: [
        ById<"memberId", {
            request: CredentialRequest;
        }>,
        CredentialResponse
    ];
    rotateKeys: [
        ById<"memberId", {
            request: KeyRotationRequest;
        }>,
        SignedEnvelope
    ];
    leave: [
        ById<"memberId">,
        SignedEnvelope
    ];
    listMembers: [
        Readonly<{
            fleet?: FleetId;
        }>,
        MemberList
    ];
    getMember: [
        ById<"memberId">,
        SignedEnvelope
    ];
    listFleets: [
        Empty,
        FleetList
    ];
    getFleet: [
        ById<"fleetId">,
        SignedEnvelope
    ];
    defineFleet: [
        FleetRecord,
        SignedEnvelope
    ];
    fleetView: [
        ById<"fleetId">,
        SignedEnvelope
    ];
    fleetVerdict: [
        ById<"fleetId", {
            label: string;
        }>,
        FleetVerdict
    ];
    grantSession: [
        SessionRequest,
        SignedEnvelope
    ];
    submitWork: [
        WorkSubmissionRequest,
        WorkStatus
    ];
    workStatus: [
        ById<"submissionId">,
        WorkStatus
    ];
    workLogs: [
        ById<"submissionId">,
        WorkLogs
    ];
    report: [
        ViolationReport,
        SignedEnvelope
    ];
    auditCheckpoints: [
        Readonly<{
            fromSequence?: number;
        }>,
        AuditCheckpoints
    ];
    auditEntries: [
        Readonly<{
            from: number;
            to: number;
        }>,
        AuditEntries
    ];
};
export type EnrollmentAuthority = {
    readonly [M in keyof FleetApi]: (request: FleetApi[M][0], caller: VerifiedToken | undefined) => Promise<Outcome<FleetApi[M][1]>>;
} & Readonly<{
    authenticate(request: Readonly<{
        method: string;
        url: string;
        authorization: string;
        dpop: string;
    }>): Promise<Outcome<VerifiedToken>>;
    tick(): Promise<void>;
}>;
export type FleetClient = {
    readonly [M in Exclude<keyof FleetApi, BrowserOnly>]: (request: FleetApi[M][0]) => Promise<Outcome<FleetApi[M][1]>>;
};
export type FleetCommands = Pick<EnrollmentAuthority, "listFleets" | "getFleet" | "defineFleet" | "fleetView" | "fleetVerdict" | "grantSession" | "submitWork">;
export type AuthorityParts = Readonly<{
    signIn: ReturnType<typeof createSignIn>;
    recorder: ReturnType<typeof createRecorder>;
    projection: ReturnType<typeof createRegistryProjection>;
    fleets: FleetCommands;
    audit: ReturnType<typeof createAuditChain>;
    checkClaim: typeof checkClaim;
}>;
export type LocalFleetInit = Readonly<{
    tenant: TenantId;
    fleetId: FleetId;
    coordination: CoordinationMode;
    policy: FleetPolicy;
    owner: PrincipalRef;
    members: readonly Readonly<{
        kind: MemberKind;
        name: MemberName;
        displayName: string;
        credentialRef: string;
        endpointDigest: string;
    }>[];
    now: Clock;
    log: FleetLog;
}>;

export declare function parsePublicJwk(json: string): Outcome<PublicJwk>;
export declare function jwkThumbprint(jwk: PublicJwk): string;
export declare function memberIdFromJwk(jwk: PublicJwk): MemberId;
export declare function sponsoredMemberId(tenant: TenantId, kind: MemberKind, fleet: FleetId, name: MemberName): MemberId;
export declare function signEnvelope(signer: Signer, context: FleetContext, payload: Uint8Array): Promise<SignedEnvelope>;
export declare function verifyEnvelope(envelope: SignedEnvelope, expected: FleetContext, key: PublicKeyRef | PublicJwk): boolean;
export declare function verifyWitnessed(envelope: WitnessedEnvelope, expected: FleetContext, trust: TrustRecord): boolean;
export declare function acceptTrust(pinned: TrustRecord | undefined, next: WitnessedEnvelope): Outcome<TrustRecord>;
export declare function mintDpopProof(signer: Signer, publicJwk: PublicJwk, input: Readonly<{
    htm: string;
    htu: string;
    accessToken?: string;
    nowMs: number;
}>): Promise<string>;
export declare function verifyDpopProof(input: Readonly<{
    proof: string;
    htm: string;
    htu: string;
    accessToken?: string;
    nowMs: number;
    replay: ReplayStore;
}>): Promise<Outcome<Readonly<{
    jkt: string;
    jwk: PublicJwk;
}>>>;
export declare function seal(recipient: PublicKeyRef, plaintext: Uint8Array, context: FleetContext, associatedData: Uint8Array): SealedBox;
export declare function openSealedWith(privateKey: KeyObject, box: SealedBox, context: FleetContext, associatedData: Uint8Array): Outcome<Uint8Array>;
export declare function sessionKeys(sharedSecret: Uint8Array, sessionId: string): Readonly<{
    initiatorToAcceptor: Uint8Array;
    acceptorToInitiator: Uint8Array;
}>;
export declare function fingerprintWords(thumbprint: string): readonly [
    string,
    string,
    string,
    string
];
export declare function generateDpopKey(): Readonly<{
    signer: Signer;
    publicJwk: PublicJwk;
}>;
export declare function createMemoryKeyStore(): KeyStore;
export declare function createMemoryCredentialIssuer(now: Clock): CredentialIssuer;
export type JsonWebKeySet = Readonly<{
    keys: readonly JsonObject[];
}>;
export declare const JWS_ALGORITHMS: readonly [
    "RS256",
    "ES256",
    "EdDSA",
    "HS256"
];
export type JwsAlgorithm = (typeof JWS_ALGORITHMS)[number];
export type JwsAlgorithms = readonly [
    JwsAlgorithm,
    ...JwsAlgorithm[]
];
export type JwsPolicy = Readonly<{
    algorithms: JwsAlgorithms;
    maxTokenBytes?: number;
}>;
export type JwtPolicy = JwsPolicy & Readonly<{
    issuer: string | readonly string[];
    audience: string;
    now: Clock;
    skewSeconds?: number;
    requireNotBefore?: boolean;
}>;
export declare const TOKEN_REFUSAL_REASONS: readonly [
    "malformed",
    "algorithm",
    "kid",
    "key",
    "signature",
    "issuer",
    "audience",
    "expired",
    "premature"
];
export type TokenRefusalReason = (typeof TOKEN_REFUSAL_REASONS)[number];
export type VerifiedJws = Readonly<{
    algorithm: JwsAlgorithm;
    kid: string | undefined;
    header: JsonObject;
    payload: JsonObject;
}>;
export type VerifiedJwt = VerifiedJws & Readonly<{
    issuer: string;
    expiresAtSeconds: number;
}>;
export declare function verifyJws(token: string, keys: JsonWebKeySet, policy: JwsPolicy): Outcome<VerifiedJws>;
export declare function verifyJwt(token: string, keys: JsonWebKeySet, policy: JwtPolicy): Outcome<VerifiedJwt>;

export declare function decideGoverned(deps: Pick<AuthorityDeps, "tenant" | "store" | "policy" | "decisions" | "now">, request: PolicyRequest): Promise<Outcome<PolicyDecision>>;
export declare function createFleetCommands(deps: Pick<AuthorityDeps, "tenant" | "store" | "bus" | "policy" | "decisions" | "recordSigner" | "now" | "log"> & Readonly<{
    mode: "authority" | "local";
}>): FleetCommands;
export declare function createLocalFleet(init: LocalFleetInit): Promise<Readonly<{
    registry: RegistryView;
    fleet: FleetRecord;
    members: readonly MemberRecord[];
}>>;
export declare function createEnrollmentAuthority(deps: AuthorityDeps, parts: AuthorityParts): EnrollmentAuthority;
export declare function createRecorder(deps: Pick<AuthorityDeps, "tenant" | "store" | "bus" | "metering" | "now" | "log">): Readonly<{
    start(): void;
    stop(): Promise<void>;
    workStatus(submissionId: string): Promise<Outcome<WorkStatus>>;
    workLogs(submissionId: string): Promise<Outcome<WorkLogs>>;
    reliability(): ReadonlyMap<MemberId, ReliabilitySamples>;
}>;
export declare function createRegistryProjection(deps: Pick<AuthorityDeps, "tenant" | "store" | "bus" | "recordSigner" | "incarnation" | "metering" | "now" | "log"> & Readonly<{
    reliability(): ReadonlyMap<MemberId, ReliabilitySamples>;
}>): Readonly<{
    tick(): Promise<void>;
    caughtUp(): Promise<void>;
}>;
export declare function createSignIn(deps: Pick<AuthorityDeps, "tenant" | "store" | "bus" | "issuer" | "directory" | "signIn" | "now" | "log">): Readonly<{
    start(request: SignInStart): Promise<Outcome<SignInChallenge>>;
    device(request: SignInDeviceCode): Promise<Outcome<SignInChallenge>>;
    callback(request: SignInCallback): Promise<Outcome<ApprovalView>>;
    approval(state: string): Promise<Outcome<ApprovalView>>;
    approve(request: ApprovalDecision): Promise<Outcome<ApprovalResult>>;
    complete(request: SignInComplete, dpop: string): Promise<Outcome<PersonCredential>>;
    poll(request: SignInPoll, dpop: string): Promise<Outcome<PersonCredential>>;
    refresh(caller: VerifiedToken, dpop: string): Promise<Outcome<PersonCredential>>;
}>;

export declare function buildObservation(input: Observation, signer: Signer | undefined): Promise<SignedEnvelope | Observation>;
export declare function acceptObservation(keyed: KeyedEnvelope, registry: RegistryView, lastIssuedAtMs: number | undefined, nowMs: number): Promise<Outcome<Observation>>;
export declare function fitWork(observation: Observation, needs: WorkNeeds): Readonly<{
    fits: true;
    copies: number;
} | {
    fits: false;
    lacking: "slot" | "memory" | "disk" | "platform" | "label" | "sandbox" | "docker";
}>;
export declare function failingLongerThan(observation: Observation, ms: number): boolean;
export declare function eligibleForActive(observations: readonly NamedObservation[], options: Readonly<{
    mode: "failover" | "switch";
    recoveryPointMs: number | undefined;
}>): readonly EligibleMember[];
export declare function rankMembers(digest: WorkDigest, candidates: readonly Readonly<{
    memberId: MemberId;
    copies: number;
    reliability: number;
}>[]): readonly MemberId[];
export declare function leaderOf(ranked: readonly MemberId[], self: MemberId): MemberId;
export declare function claimTurn(input: Readonly<{
    digest: WorkDigest;
    self: MemberId;
    ranked: readonly MemberId[];
    queuedAtMs: number;
    nowMs: number;
    stepMs: number;
    maxRank: number;
}>): Readonly<{
    rank: number;
    waitMs: number;
}>;
export declare function fleetView(fleet: FleetRecord, members: readonly MemberRecord[], observations: readonly Observation[], reliability: ReadonlyMap<MemberId, ReliabilitySamples>, nowMs: number): FleetView;
export declare function fleetVerdict(view: FleetView, label: string, nowMs: number): FleetVerdict;
export declare function createReliabilityLedger(options?: Readonly<{
    halfLifeMs: number;
}>): Readonly<{
    record(receipt: WorkReceipt): void;
    samples(): ReadonlyMap<MemberId, ReliabilitySamples>;
}>;

export declare function parseAssignmentEntry(input: AssignmentEntry): AssignmentEntry;
export declare function assignmentKey(entry: AssignmentEntry): string;
export declare function fleetMajority(count: number): number;
export declare function resolveAssignment(members: readonly MemberName[], replies: readonly AssignmentReply[]): AssignmentResolution;
export declare function parseAssignmentRegister(replicas: readonly AssignmentReplica[], options?: Readonly<{
    classify?: FailureClassifier;
    earlyCurrent?: AssignmentRegister["earlyCurrent"];
    stopAfterMajority?: boolean;
}>): AssignmentRegister;
export declare function readAssignmentReplies(register: AssignmentRegister, limit?: number): Promise<readonly AssignmentReply[]>;
export declare function readCurrentAssignment(register: AssignmentRegister): Promise<AssignmentResolution>;
export declare function proposeAssignment(register: AssignmentRegister, proposal: AssignmentProposal): Promise<AssignmentProposalOutcome>;
export declare function bootstrapAssignment(register: AssignmentRegister, active: MemberName): Promise<AssignmentProposalOutcome>;
export declare function completeAssignment(register: AssignmentRegister): Promise<AssignmentResolution>;
export declare function overrideAssignment(register: AssignmentRegister, override: AssignmentOverride): Promise<AssignmentProposalOutcome>;
export declare function proposeMembership(register: AssignmentRegister, change: Readonly<{
    pin?: readonly MemberName[];
    add?: MemberName;
    remove?: MemberName;
    expectedEpoch: number;
    decidedBy: string;
    nowMs: number;
}>): Promise<AssignmentProposalOutcome>;
export declare function decidingSet(entry: AssignmentEntry): readonly MemberName[] | undefined;
export declare function encodeAssignmentLog(entries: readonly AssignmentEntry[]): string;
export declare function decodeAssignmentLog(value: string): AssignmentEntry[];
export declare function ephemeralAssignmentReplica(state: EphemeralStatePort, id: MemberName, options?: EphemeralAssignmentReplicaOptions): EphemeralAssignmentReplica;
export declare function ephemeralAssignmentRegister(replicas: readonly EphemeralAssignmentReplica[], options?: Readonly<{
    classify?: FailureClassifier;
}>): AssignmentRegister & Readonly<{
    replicas: readonly EphemeralAssignmentReplica[];
}>;
export declare function rejoinAssignmentReplicas(register: AssignmentRegister, replies?: readonly AssignmentReply[]): Promise<readonly RejoinOutcome[]>;
export declare function createOneActiveFleet(deps: OneActiveDeps): Readonly<{
    active(): Promise<Outcome<MemberName>>;
    tick(): Promise<OneActiveTick>;
    activate(epoch: number): Promise<void>;
}>;
export declare const FIRST_ASSIGNMENT_EPOCH = 1;
export declare const ASSIGNMENT_ACCEPT_OUTCOMES: readonly [
    "accepted",
    "duplicate",
    "conflict",
    "gap",
    "busy"
];
export declare const ASSIGNMENT_LOG_MAX_ENTRIES = 32;
export declare const DEFAULT_ASSIGNMENT_LOG_KEY = "hobo:fleet:assignment";

export declare function workDigest(kind: string, workKey: string): WorkDigest;
export declare function deriveTrustClass(offer: WorkOffer, self: MemberRecord): TrustClass;
export declare function requiredSandbox(trust: TrustClass, deviceClass: DeviceClass, policy: FleetPolicy, repository: string): SandboxTier | "never";
export declare function checkOrder(order: SignedEnvelope, context: Readonly<{
    self: MemberRecord;
    registry: RegistryView;
    heldClaims: ReadonlySet<WorkDigest>;
    seenOrderIds: ReadonlySet<string>;
    nowMs: number;
}>): Promise<Outcome<Readonly<{
    order: WorkOrder;
    trust: TrustClass;
    tier: SandboxTier;
}>>>;
export declare function checkAssignment(order: WorkOrder, observed: ObservedAssignment, self: MemberRecord, policy: FleetPolicy, tier: SandboxTier): boolean;
export declare function checkClaim(claim: SignedEnvelope, subject: Readonly<{
    fleet: FleetId;
    digest: WorkDigest;
}>, offer: WorkOffer, context: Readonly<{
    registry: RegistryView;
    ranked: readonly MemberId[];
    nowMs: number;
    stepMs: number;
}>): Promise<"valid" | "discard" | "not-entitled" | "early">;
export declare function createDispatcher(deps: Readonly<{
    self: DeviceKeys;
    bus: FleetBus;
    sources: readonly WorkSource[];
    report(report: ViolationReport): Promise<void>;
    now: Clock;
    log: FleetLog;
}>): Readonly<{
    start(): void;
    stop(): Promise<void>;
}>;
export declare function createExecutor(deps: Readonly<{
    self: DeviceKeys;
    state: KeyStore;
    bus: FleetBus;
    runners: readonly WorkRunner[];
    sandboxes: readonly SandboxDriver[];
    egress: EgressProxyFactory;
    capacity: CapacitySource;
    now: Clock;
    log: FleetLog;
}>): Readonly<{
    start(): void;
    drain(): Promise<void>;
    stop(): Promise<void>;
    sandboxOf(orderId: string): Sandbox | undefined;
    inUse(): number;
}>;
export declare function createOciCommandSource(bus: FleetBus): WorkSource;
export declare function createOciCommandRunner(): WorkRunner;

export declare function authoriseSession(peer: string, grant: SignedEnvelope, context: Readonly<{
    self: MemberId;
    registry: RegistryView;
    nowMs: number;
}>): Promise<Outcome<SessionGrant>>;
export declare function frameStream(raw: FleetStream, keys: Readonly<{
    send: Uint8Array;
    receive: Uint8Array;
}>): FleetStream;
export declare function selectTransport(transports: readonly FleetTransport[], grant: SignedEnvelope, signal: AbortSignal, log: FleetLog): Promise<Outcome<FleetStream>>;
export declare function serveSessions(deps: Readonly<{
    transports: readonly FleetTransport[];
    registry: RegistryView;
    self: DeviceKeys;
    sandboxOf(orderId: string): Sandbox | undefined;
    bus: FleetBus;
    now: Clock;
    log: FleetLog;
}>): Subscription;
export declare function fetchBlob(stream: FleetStream, digest: string): AsyncIterable<Uint8Array>;

export declare function createAuditChain(deps: Readonly<{
    store: FleetEventStore;
    log: AuditLog;
    signer: Signer;
    incarnation: number;
    now: Clock;
}>): Readonly<{
    tick(): Promise<void>;
}>;
export declare function verifyAuditChain(entries: readonly AuditEntry[], checkpoints: readonly WitnessedEnvelope[], trust: TrustRecord): Outcome<Readonly<{
    entries: number;
    finalThrough: number;
}>>;
export declare function createWitness(deps: Readonly<{
    log: AuditLog;
    registryChanges(handler: (key: string, recordSequence: number) => Promise<void>): Subscription;
    trust(): TrustRecord;
    signer: Signer;
    publish(cosignature: SignedEnvelope, of: "checkpoint" | "trust"): Promise<void>;
    now: Clock;
    log2: FleetLog;
}>): Readonly<{
    start(): void;
    stop(): Promise<void>;
}>;
export declare function verifyChainAcrossTrust(entries: readonly AuditEntry[], checkpoints: readonly WitnessedEnvelope[], trust: TrustRecord, journal: readonly EventEnvelope[]): Outcome<Verified>;

export declare function createFleetAgent(deps: AgentDeps): Readonly<{
    enroll(request: Omit<EnrollmentRequest, "identityJwk" | "keyBundle">): Promise<Outcome<EnrollmentResponse>>;
    start(): Promise<void>;
    drain(): Promise<void>;
    stop(): Promise<void>;
    bus(): FleetBus | undefined;
    status(): Readonly<{
        member: MemberRecord | undefined;
        bus: string;
        tiers: readonly SandboxTier[];
    }>;
}>;

export declare function createFleetClient(options: Readonly<{
    origin: string;
    fetch: typeof fetch;
    auth: Readonly<{
        token(): Promise<string>;
        signer: Signer;
        publicJwk: PublicJwk;
    }> | undefined;
}>): FleetClient;

export declare function parseFleetVerdict(json: string, nowMs: number): {
    state: "OPEN" | "BUSY" | "NO_MEMBER" | "NO_CAPACITY";
    freeSlots: number;
} | undefined;

export declare function runBusConformance(make: () => Promise<AuthorityBus>): void;
export declare function runTransportConformance(make: () => Promise<readonly [
    FleetTransport,
    FleetTransport
]>): void;
export declare function runSandboxConformance(make: () => SandboxDriver): void;
export declare function runSandboxIsolationProbe(make: () => Promise<SandboxDriver>, options: Readonly<{
    probeImage: string;
    allowedHost: string;
    egress: EgressProxyFactory;
}>): void;
export declare function runKeyStoreConformance(make: () => KeyStore): void;
export declare function runReplicaConformance(make: (id: MemberName) => AssignmentReplica): void;
export declare function runJournalConformance(make: () => Promise<FleetEventStore>): void;
export declare function createFakeSandboxDriver(tier: SandboxTier): SandboxDriver & Readonly<{
    runs: readonly string[];
}>;
export declare function createMemoryBus(now: Clock): AuthorityBus;
export declare function createMemoryEventStore(): FleetEventStore;
export declare function createTestAuthority(now: Clock): Promise<Readonly<{
    authority: EnrollmentAuthority;
    bus: AuthorityBus;
    store: FleetEventStore;
    trust: WitnessedEnvelope;
    signInAs(principal: PrincipalRef, tags: readonly string[]): Promise<string>;
}>>;
