(assert (= tick observed))
(assert (= fenced fencing))
(assert (= admitted admission))
(assert (and (>= observed 0) (<= observed 4294967295)
 (<= 0 epoch) (<= epoch 4294967295)
 (<= 0 pathEpoch) (<= pathEpoch 4294967295)))
(define-fun targetAuthorized () Bool
 (and single (or switching failover) targetPresent witnessed (evidenceAt fleetPick) matching eligible
  present incumbent (not unchanged) same
  safeTime (<= (* observed 1000) at) (< at (* 1000 (+ observed 1)))
  (= writer fencing)
  (=> writer (and pathPresent lagPresent epochPresent successorPresent
   (=> failover (and reportedLossSafe measuredLagPresent (= measuredLag loss)))
   (= reported epoch) (< reported 4294967295) (= (- pathEpoch epoch) 1)
   safeLoss (<= 0 loss) (<= loss lag)))))
(push)
(assert (not (and
 (=> (and fleet dispatch) (and targetAuthorized minimumPlan))
 (=> (and writer dispatch) (and fleet targetAuthorized fencing))
 (=> (and writer applied) (and fleet matchesEvidence matchesRevision targetAuthorized))
 (=> (and writer (= epoch 4294967295)) (not dispatch))
 (=> (and fleet (or (not same) (not safeTime))) (not reserve)))))
(check-sat)
(pop)
(push)(assert (and writer applied (= epoch 4294967294) (= lag loss) (= at (+ (* observed 1000) 999))))(check-sat)(pop)
(push)(assert (and (not writer) fleet applied (= at (* observed 1000))))(check-sat)(pop)
(push)(assert (and (not fleet) applied))(check-sat)(pop)
(push)(assert (and writer fleet optimal (not safeLoss) held))(check-sat)(pop)

(push)(assert (and writer applied failover (= loss 0) (= measuredLag 0)))(check-sat)(pop)
(push)(assert (and writer applied switching (not failover) (not reportedLossSafe)))(check-sat)(pop)
(push)(assert (and writer failover optimal (not reportedLossSafe) held))(check-sat)(pop)
