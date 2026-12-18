(declare-const stream Int)
(declare-const usage Int)
(declare-const moving Int)
(declare-const usageSpec Int)
(declare-const movingSpec Int)
(declare-const rentalSpec Int)
(declare-const delaySpec Int)
(declare-const passed Int)
(declare-const validPrefix Bool)
(define-fun bit ((p Bool)) Int (ite p 1 0))
(define-fun related ((u Int)(m Int)(f Int)(d Int)(p Int)
 (units Int)(fees Int)(rentals Int)(slowest Int)(legal Bool)) Bool
 (and (>= units 0) (>= fees 0) (>= rentals 0) (>= slowest 0)
 (= u units) (= m fees) (= f rentals) (= d slowest) (= p (bit legal))))
(assert (related usage moving fixed delay passed usageSpec movingSpec rentalSpec delaySpec validPrefix))
(assert (and (<= 0 stream) (<= stream 4)))
(define-fun resource () Bool (= stream 0))
(define-fun demand () Bool (= stream 1))
(define-fun allocation () Bool (= stream 2))
(define-fun reservation () Bool (= stream 3))
(define-fun timing () Bool (= stream 4))
@fits
@charge
@transfer
@admitted
@recovers
@rental
@measured
@onTime
@maximum
(define-fun checks () Int
 (ite resource fits (ite allocation (* admitted recovers) (ite timing onTime 1))))
(define-fun nextUsage () Int (+ usage (ite resource charge 0)))
(define-fun nextMovement () Int (+ moving (ite demand transfer 0)))
(define-fun nextFixed () Int (+ fixed (ite reservation rental 0)))
(define-fun nextDelay () Int (ite timing maximum delay))
(define-fun nextChecks () Int (* passed checks))
(define-fun refUsage () Int (+ usageSpec (ite resource (* rate load) 0)))
(define-fun refMoves () Int (+ movingSpec (ite (and demand (= served 1) (= moved 1)) fee 0)))
(define-fun refRent () Int (+ rentalSpec (ite (and reservation (= reserved 1)) rent 0)))
(define-fun elapsed () Int (ite (= chosen 1) (* slowdown pathDelay) 0))
(define-fun refDelay () Int (ite (and timing (> elapsed delaySpec)) elapsed delaySpec))
(define-fun refChecks () Bool
 (and validPrefix (=> resource (<= (* load 10000) (* capacity derating)))
 (=> (and allocation (= chosen 1)) (and (= eligible 1) (<= recovery rto)))
 (=> (and timing (= chosen 1)) (<= elapsed (* deadline 10000)))))
(define-fun nextCash () Int (+ nextUsage nextMovement))
@composedBill
(check-sat)
(push)
(assert (not (and
 (related 0 0 0 0 1 0 0 0 0 true)
 (related nextUsage nextMovement nextFixed nextDelay nextChecks refUsage refMoves refRent refDelay refChecks)
 (= nextCash (+ refUsage refMoves))
 (= composedBill (+ refUsage refMoves refRent))
 (= (= nextChecks 1) refChecks))))
(check-sat)
(pop)
