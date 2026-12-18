--------------------------- MODULE AuthorityBinding ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS MaxSvid, MaxGrant
Subjects == {"a", "b"}
TenantOf(s) == IF s = "a" THEN "t1" ELSE "t2"
Verbs == {"r", "w"}
Svids == 1..MaxSvid
Grants == 1..MaxGrant
NoSvid == [st |-> "none", sub |-> "none", scope |-> {}, parent |-> 0]
NoGrant == [st |-> "none", src |-> 0, verb |-> "none"]
NoUse == [g |-> 0, gTenant |-> "none", pTenant |-> "none", verb |-> "none",
          pScope |-> {}, grantLive |-> TRUE, srcUsable |-> TRUE, pUsable |-> TRUE]
VARIABLES svid, grant, lastUse
vars == <<svid, grant, lastUse>>

Usable(i) == svid[i].st \in {"live", "renewed"}
FreeSvids == {i \in Svids : svid[i].st = "none"}
FreeGrants == {g \in Grants : grant[g].st = "none"}
First(S) == CHOOSE i \in S : \A j \in S : i <= j

Init == /\ svid = [i \in Svids |-> NoSvid]
        /\ grant = [g \in Grants |-> NoGrant]
        /\ lastUse = NoUse

Issue(s, sc) == /\ FreeSvids # {} /\ sc # {}
                /\ svid' = [svid EXCEPT ![First(FreeSvids)] =
                             [st |-> "live", sub |-> s, scope |-> sc, parent |-> 0]]
                /\ lastUse' = NoUse
                /\ UNCHANGED grant

Rotate(i, sc) == /\ svid[i].st = "live"
                 /\ sc \subseteq svid[i].scope /\ sc # {}
                 /\ FreeSvids # {}
                 /\ LET j == First(FreeSvids) IN
                    svid' = [svid EXCEPT
                       ![j] = [st |-> "live", sub |-> svid[i].sub, scope |-> sc, parent |-> i],
                       ![i].st = IF sc = svid[i].scope THEN "renewed" ELSE "retired"]
                 /\ lastUse' = NoUse
                 /\ UNCHANGED grant

RevokeSvid(i) == /\ Usable(i)
                 /\ svid' = [svid EXCEPT ![i].st = "retired"]
                 /\ lastUse' = NoUse
                 /\ UNCHANGED grant

Grant(i, v) == /\ Usable(i) /\ v \in svid[i].scope
               /\ FreeGrants # {}
               /\ grant' = [grant EXCEPT ![First(FreeGrants)] =
                             [st |-> "live", src |-> i, verb |-> v]]
               /\ lastUse' = NoUse
               /\ UNCHANGED svid

RevokeGrant(g) == /\ grant[g].st = "live"
                  /\ grant' = [grant EXCEPT ![g].st = "revoked"]
                  /\ lastUse' = NoUse
                  /\ UNCHANGED svid

Use(g, p) == LET src == grant[g].src IN
             /\ grant[g].st = "live"
             /\ Usable(src)
             /\ Usable(p)
             /\ svid[p].sub = svid[src].sub
             /\ grant[g].verb \in svid[p].scope
             /\ lastUse' = [g |-> g, gTenant |-> TenantOf(svid[src].sub),
                            pTenant |-> TenantOf(svid[p].sub), verb |-> grant[g].verb,
                            pScope |-> svid[p].scope, grantLive |-> grant[g].st = "live",
                            srcUsable |-> Usable(src), pUsable |-> Usable(p)]
             /\ UNCHANGED <<svid, grant>>

Next == \/ \E s \in Subjects, sc \in SUBSET Verbs : Issue(s, sc)
        \/ \E i \in Svids, sc \in SUBSET Verbs : Rotate(i, sc)
        \/ \E i \in Svids : RevokeSvid(i)
        \/ \E i \in Svids, v \in Verbs : Grant(i, v)
        \/ \E g \in Grants : RevokeGrant(g)
        \/ \E g \in Grants, p \in Svids : Use(g, p)
Spec == Init /\ [][Next]_vars

TypeOK == /\ \A i \in Svids : svid[i].st \in {"none", "live", "renewed", "retired"}
                                /\ svid[i].scope \subseteq Verbs
                                /\ svid[i].parent \in 0..MaxSvid
          /\ \A g \in Grants : grant[g].st \in {"none", "live", "revoked"}
                                /\ grant[g].src \in 0..MaxSvid

NoCrossTenantUse == lastUse.g # 0 => lastUse.gTenant = lastUse.pTenant

ScopeNeverWidens ==
    /\ \A i \in Svids : svid[i].parent # 0 =>
          svid[i].scope \subseteq svid[svid[i].parent].scope
    /\ \A g \in Grants : grant[g].st # "none" =>
          grant[g].verb \in svid[grant[g].src].scope
    /\ lastUse.g # 0 => lastUse.verb \in lastUse.pScope

RevocationEffective ==
    lastUse.g # 0 => lastUse.grantLive /\ lastUse.srcUsable /\ lastUse.pUsable

RoleChangeRetires ==
    \A i \in Svids : svid[i].parent # 0 /\ svid[i].scope # svid[svid[i].parent].scope
        => svid[svid[i].parent].st = "retired"

SingleSuccessor ==
    \A i, j \in Svids : i # j /\ svid[i].parent # 0 => svid[i].parent # svid[j].parent

NoCrossTenantAttempt == ~(\E g \in Grants, p \in Svids :
    grant[g].st = "live" /\ Usable(grant[g].src) /\ Usable(p)
    /\ TenantOf(svid[p].sub) # TenantOf(svid[grant[g].src].sub))
NoRoleChange == ~(\E i \in Svids : svid[i].parent # 0
    /\ svid[i].scope # svid[svid[i].parent].scope /\ \E g \in Grants : grant[g].src = i)
NoUseAfterRenewal == ~(lastUse.g # 0 /\ \E i \in Svids : svid[i].st = "renewed")
===============================================================================
