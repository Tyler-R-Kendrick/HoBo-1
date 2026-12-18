
(assert (= @name_nextMass 10000))
(assert (= (select valid @id) (distinct (* @name_nextPassed @name_available) 0)))
(assert (= (select scores @id) (point @name_nextSpent @name_nextPeak @name_nextRisk)))
(assert (= @nameValid (and @name_legal (<= @name_availability (- 10000 @name_failedTotal)))))
(assert (= @nameCost (+ @name_variableTotal (* 10000 @name_fixed))))
(assert (= @namePeak @name_worstDelay))
(assert (= @nameRisk @name_failedTotal))
