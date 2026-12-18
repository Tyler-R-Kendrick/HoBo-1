(set-logic QF_LIA)
; Absent epochs are represented by -1. The reconciliation state carries
; the newest proposal, completion and rollback across repeated flags.
(declare-const proposed Int)
(declare-const last Int)
(declare-const rollback Int)
(declare-const resolved Int)
(declare-const now Int)
(declare-const cooldown Int)
(declare-const recovery Int)
(define-fun cap () Int 9007199254740991)
(define-fun epoch ((t Int)) Bool (and (>= t 0) (<= t cap)))
(define-fun optional ((t Int)) Bool (or (= t (- 1)) (epoch t)))
(assert (and (optional proposed) (optional last) (optional rollback)
 (epoch resolved) (epoch now) (epoch cooldown) (epoch recovery)))
(define-fun valid () Bool (not @stale))
(define-fun retained () Int @retained)
(define-fun completionOver () Bool @overflowCompleted)
(define-fun rollbackOver () Bool @overflowRollback)
(define-fun priorRollback () Bool (distinct retained (- 1)))
(define-fun refusal () Int
 (ite completionOver 1
  (ite @coolingCompleted 2
   (ite (and priorRollback rollbackOver) 3
    (ite (and priorRollback @coolingRollback) 4 0)))))
(define-fun deadline () Int
 (ite (= refusal 2) @deadlineCompleted (ite (= refusal 4) @deadlineRollback (- 1))))
(define-fun ready () Bool (= refusal 0))
(define-fun lower () Int (+ resolved cooldown))
(define-fun recoverAt () Int (+ rollback recovery))
(define-fun laterRollback () Bool (and (epoch rollback) (< now recoverAt)))
(define-fun expected () Int
 (ite (> lower cap) 1
  (ite (< now lower) 2
   (ite laterRollback (ite (> recoverAt cap) 3 4) 0))))
(check-sat)
(push)
(assert (not (and
 (= valid (and (>= resolved proposed) (>= resolved last) (>= resolved rollback)))
 (=> valid (= retained rollback))
 (=> (and valid ready) (and (>= now proposed) (>= now resolved)
    (>= now (+ last cooldown))
    (or (= rollback (- 1)) (>= now (+ rollback recovery)))))
 (=> valid (= ready (and (>= now (+ resolved cooldown))
   (or (= rollback (- 1)) (>= (- now rollback) recovery))))))))
(check-sat)
(pop)
(push)(assert (and valid (= resolved rollback) (> recovery cooldown) (not ready) (= now (+ resolved cooldown))))(check-sat)(pop)
(push)(assert (and valid ready (= now cap) (= now (+ rollback recovery)) (> recovery cooldown)))(check-sat)(pop)
(push)(assert (and valid (= rollback cap) (> recovery 0) (not ready)))(check-sat)(pop)
(push)
(assert (and valid (not (and
 (= refusal expected)
 (= deadline (ite (= expected 2) lower (ite (= expected 4) recoverAt (- 1))))
 (=> (distinct deadline (- 1)) (and (epoch deadline) (> deadline now)))
 (=> (= refusal 4) (>= now lower))
 (=> ready (and (>= now lower) (not laterRollback)))))))
(check-sat)(pop)
(push)(assert (and valid (= refusal 1) (= resolved cap)))(check-sat)(pop)
(push)(assert (and valid (= refusal 2) laterRollback (> recoverAt cap) (= lower cap)))(check-sat)(pop)
(push)(assert (and valid (= refusal 3) (= now lower)))(check-sat)(pop)
(push)(assert (and valid (= refusal 4) (= now lower) (= recoverAt cap)))(check-sat)(pop)
(push)(assert (and valid ready (not priorRollback) (= now lower) (= recovery cap)))(check-sat)(pop)
