(set-logic ALL)
(declare-datatype Result ((registered) (proposed) (lowered) (advanced) (completed) (restored) (flagged) (resolved)
 (pending) (already) (running) (failed) (absent) (unchanged) (completionDelay) (rollbackDelay)
 (exceeded) (notLowered) (waitMore) (inactive) (regressed) (partial) (notPending) (fallthrough)))
(define-fun cap () Int 9007199254740991)
(declare-const phase Int)
(declare-const version Int)
(declare-const wanted Int)
(declare-const ready Bool)
(declare-const same Bool)
(declare-const supplied Bool)
(declare-const incumbent Bool)
(declare-const hasCompletion Bool)
(declare-const hasRollback Bool)
(declare-const hasProposal Bool)
(declare-const lastEnd Int)
(declare-const lastUndo Int)
(declare-const start Int)
(declare-const stamp Int)
(declare-const delay Int)
(declare-const retry Int)
(declare-const swaps Int)
(declare-const quota Int)
(declare-const ttl Int)
(declare-const previous Int)
(declare-const low Int)
(declare-const waited Int)
(declare-const weight Int)
(declare-const next Int)
(assert (and (<= 0 phase 5) (<= 0 version cap) (<= 0 wanted cap)
 (<= 0 lastEnd cap) (<= 0 lastUndo cap) (<= 0 start cap) (<= 0 stamp cap)
 (<= 0 delay cap) (<= 0 retry cap) (<= 0 swaps cap) (<= 1 quota cap)
 (<= 5 ttl cap) (<= 5 previous cap) (<= 5 low cap) (<= 0 waited cap)
 (<= 0 weight 100) (<= 0 next 100)))
(define-fun active () Bool (or (= phase 2) (= phase 3)))
(define-fun guarded () Bool (and (= wanted version) (< version (- cap 1))))
(define-fun prior () Bool (or (and hasCompletion (< stamp lastEnd))
 (and hasRollback (< stamp lastUndo)) (and hasProposal (< stamp start))))
(define-fun request () Int (ite (< ttl 31) (- ttl 1) 30))
(define-fun allowed () Result
 (ite same unchanged
 (ite (or (not ready) (and supplied (not incumbent))) failed
 (ite (and hasCompletion (> (+ lastEnd delay) cap)) failed
 (ite (and hasCompletion (< (- stamp lastEnd) delay)) completionDelay
 (ite (and hasRollback (> (+ lastUndo retry) cap)) failed
 (ite (and hasRollback (< (- stamp lastUndo) retry)) rollbackDelay
 (ite (<= quota swaps) exceeded (ite (= ttl 5) notLowered proposed)))))))))
(define-fun registerSpec () Result
 (ite (= phase 0) registered (ite active running (ite (= phase 5) pending already))))
(define-fun proposeSpec () Result
 (ite (< (- cap version) 104) failed (ite (= phase 0) absent
 (ite (= phase 5) pending (ite active running allowed)))))
(define-fun lowerSpec () Result
 (ite (not guarded) failed (ite (distinct phase 2) inactive
 (ite (distinct previous ttl) notLowered (ite (> ttl waited) waitMore
 (ite (= low request) lowered notLowered))))))
(define-fun rampSpec () Result
 (ite (not guarded) failed (ite (distinct phase 3) inactive (ite (> next weight) advanced regressed))))
(define-fun completeSpec () Result
 (ite (not guarded) failed (ite (distinct phase 3) inactive
 (ite (< weight 100) partial (ite (<= start stamp) completed failed)))))
(define-fun rollbackSpec () Result
 (ite (not guarded) failed (ite active (ite (<= start stamp) restored failed) inactive)))
(define-fun flagSpec () Result
 (ite (= phase 0) absent (ite (< version cap) flagged failed)))
(define-fun resolveSpec () Result
 (ite (not guarded) failed (ite (= phase 5) (ite prior failed resolved) notPending)))
