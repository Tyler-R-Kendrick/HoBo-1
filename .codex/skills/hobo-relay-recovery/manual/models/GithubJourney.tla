---------------------------- MODULE GithubJourney ----------------------------
EXTENDS Naturals, FiniteSets
VARIABLES installation, writer, user, pending, uncertain, stopped, dispatched, count
vars == <<installation, writer, user, pending, uncertain, stopped, dispatched, count>>
Installations == {"unknown", "absent", "uninstalled", "suspended", "installed",
                  "wrong-owner", "ambiguous"}
Users == {"unknown", "required", "authorized"}
Actions == {"create", "install", "authorize"}

Plan == CASE uncertain -> "reconcile"
          [] ~uncertain /\ pending # "none" -> "wait"
          [] OTHER -> CASE installation = "absent" ->
                               IF writer THEN "create" ELSE "connect-store"
                         [] installation = "uninstalled" -> "install"
                         [] installation = "suspended" -> "manage"
                         [] installation = "installed" /\ user = "required" -> "authorize"
                         [] installation = "installed" /\ user = "authorized" -> "reuse"
                         [] OTHER -> "check"

Init == /\ installation \in Installations
        /\ writer \in BOOLEAN
        /\ user \in Users
        /\ pending = "none"
        /\ uncertain = FALSE
        /\ stopped = FALSE
        /\ dispatched = {}
        /\ count = 0

Begin == /\ ~stopped /\ Plan \in Actions
         /\ pending' = Plan
         /\ dispatched' = dispatched \cup {Plan}
         /\ count' = count + 1
         /\ UNCHANGED <<installation, writer, user, uncertain, stopped>>
Confirm == /\ ~stopped /\ Plan = "wait"
           /\ installation' = IF pending = "create" THEN "uninstalled" ELSE "installed"
           /\ IF pending = "create" THEN user' \in Users
              ELSE user' = IF pending = "authorize" THEN "authorized" ELSE user
           /\ pending' = "none"
           /\ UNCHANGED <<writer, uncertain, stopped, dispatched, count>>
LoseReceipt == /\ ~stopped /\ Plan = "wait"
               /\ uncertain' = TRUE
               /\ UNCHANGED <<installation, writer, user, pending, stopped, dispatched, count>>
Cancel == /\ ~stopped /\ Plan = "wait"
          /\ stopped' = TRUE
          /\ UNCHANGED <<installation, writer, user, pending, uncertain, dispatched, count>>

Settled == stopped \/ (Plan \notin Actions /\ Plan # "wait")
Progress == Begin \/ Confirm \/ LoseReceipt \/ Cancel
Next == Progress \/ (Settled /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)

TypeOK == /\ installation \in Installations /\ writer \in BOOLEAN /\ user \in Users
          /\ pending \in Actions \cup {"none"} /\ uncertain \in BOOLEAN
          /\ stopped \in BOOLEAN /\ dispatched \subseteq Actions /\ count \in Nat
OnePerAction == count = Cardinality(dispatched)
CreateOnlyWhenAbsent == Plan = "create" => (installation = "absent" /\ writer)
InstallOnlyWhenNeeded == Plan = "install" => installation = "uninstalled"
AuthorizeOnlyWhenNeeded == Plan = "authorize" =>
                           (installation = "installed" /\ user = "required")
NoRedundantConsent == (installation = "installed" /\ user = "authorized" /\
                       pending = "none" /\ ~uncertain) => Plan = "reuse"
WaitForReceipt == pending # "none" => Plan \in {"wait", "reconcile"}
HoldAmbiguity == uncertain => Plan = "reconcile"
Settles == <>Settled
NoNewAppSuccess == ~(Plan = "reuse" /\ count = 3)
NoExistingSuccess == ~(Plan = "reuse" /\ count = 0)
NoMissingReceipt == ~(uncertain /\ count = 2)
=============================================================================
