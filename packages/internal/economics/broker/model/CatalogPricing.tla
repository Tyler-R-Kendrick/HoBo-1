-------------------------- MODULE CatalogPricing --------------------------
EXTENDS Naturals

Statuses == {"missing", "unknown", "estimate", "verified-zero", "invalid"}
Prices == {"zero", "positive", "invalid"}
\* Unknown variants cover case and whitespace; oversized covers units longer
\* than the implementation's 128 UTF-16-code-unit bound.
Units == {"known", "unknown", "unknown-variant", "oversized"}
VARIABLES phase, status, price, unit, seenStatus, seenPrice, seenUnit
vars == <<phase, status, price, unit, seenStatus, seenPrice, seenUnit>>

Usable(s, p, u) == /\ u = "known"
                   /\ \/ /\ p = "positive" /\ s \in {"missing", "estimate"}
                      \/ /\ p = "zero" /\ s = "verified-zero"
Init == /\ phase = "ready"
        /\ status \in Statuses /\ price \in Prices /\ unit \in Units
        /\ seenStatus = "missing" /\ seenPrice = "invalid" /\ seenUnit = "unknown"
Observe == /\ phase = "ready" /\ phase' = "observed"
           /\ seenStatus' = status /\ seenPrice' = price /\ seenUnit' = unit
           /\ UNCHANGED <<status, price, unit>>
Change(s, p, u) == /\ phase = "observed" /\ s \in Statuses /\ p \in Prices /\ u \in Units
                   /\ status' = s /\ price' = p /\ unit' = u
                   /\ UNCHANGED <<phase, seenStatus, seenPrice, seenUnit>>
Select == /\ phase = "observed" /\ status = seenStatus /\ price = seenPrice /\ unit = seenUnit
          /\ Usable(seenStatus, seenPrice, seenUnit) /\ phase' = "selected"
          /\ UNCHANGED <<status, price, unit, seenStatus, seenPrice, seenUnit>>
Reject == /\ phase = "observed" /\ phase' = "rejected"
          /\ UNCHANGED <<status, price, unit, seenStatus, seenPrice, seenUnit>>
Next == Observe \/ (\E s \in Statuses, p \in Prices, u \in Units : Change(s, p, u)) \/ Select \/ Reject
Spec == Init /\ [][Next]_vars

TypeOK == /\ phase \in {"ready", "observed", "selected", "rejected"}
          /\ status \in Statuses /\ seenStatus \in Statuses
          /\ price \in Prices /\ seenPrice \in Prices
          /\ unit \in Units /\ seenUnit \in Units
SelectedKnown == phase = "selected" => status # "unknown"
ZeroVerified == phase = "selected" /\ price = "zero" => status = "verified-zero"
UnitKnown == phase = "selected" => unit = "known"
SelectedFresh == phase = "selected" => /\ status = seenStatus /\ price = seenPrice /\ unit = seenUnit
SelectedValid == phase = "selected" => Usable(status, price, unit)
WitnessZero == ~(phase = "selected" /\ price = "zero")
WitnessPositive == ~(phase = "selected" /\ price = "positive")
WitnessUnknown == ~(phase = "rejected" /\ status = "unknown")
WitnessUnknownVariant == ~(phase = "rejected" /\ unit = "unknown-variant")
WitnessOversized == ~(phase = "rejected" /\ unit = "oversized")
=============================================================================
