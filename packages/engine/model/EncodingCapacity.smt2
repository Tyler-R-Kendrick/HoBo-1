(define-fun permittedIssue () Bool
 (and reachedEncoder representable deliverFirst
  (distinct (phase prior) 2) (> revision (rev prior))
  (>= observed (stamp prior)) (<= (position prior) 9007199254740989)))
(push)
(assert (not (and
 (= issued permittedIssue)
 (=> held (= wrote (and deliverFirst (distinct (phase prior) 2) (> revision (rev prior))
  (>= observed (stamp prior)) (< (position prior) 9007199254740991))))
 (= dispatch (and permittedIssue acknowledgeFirst fresh))
 (=> permittedIssue
  (and (= (position stored) (+ (position prior) 1)) (roomFor stored 1)
   (= (token stored) evidence) (= (stamp stored) observed) (= (rev stored) revision)))
 (=> (and reachedEncoder (not permittedIssue))
  (and (= prior finalRow) (not dispatch) (not released) (not applied)))
 (=> (and held wrote (= (position prior) 9007199254740990))
  (and (= (position finalRow) 9007199254740991) (not issued)))) ))
(check-sat)(pop)
(push)(assert (and issued (= (position prior) 9007199254740989) (= (stamp prior) observed) applied))(check-sat)(pop)
(push)(assert (and held wrote (= (position prior) 9007199254740990)))(check-sat)(pop)
(push)(assert (and reachedEncoder representable deliverFirst acknowledgeFirst fresh
 (distinct (phase prior) 2) (> revision (rev prior)) (= observed (stamp prior))
 (= (position prior) 9007199254740990) (not issued)))(check-sat)(pop)
(push)(assert (and reachedEncoder representable deliverFirst (= (phase prior) 2) (not issued)))(check-sat)(pop)
