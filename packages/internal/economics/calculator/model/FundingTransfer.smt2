(assert (= competingPrice nextRivalPrice))
(assert (=> (distinct target probe) (distinct unpaid (maximum 0.0 (- n rivalUpdated)))))
(check-sat)
(push)
(assert (not (and
 @premise
 (covered probe nextRivalPrice)
 (=> (= probe fundedKey) (covered fundedKey (+ nextRivalPrice laterFee))))))
(check-sat)
(pop)
(push)(assert (and queued (not incumbent) (> unpaid 0) (distinct probe fundedKey)))(check-sat)(pop)
(push)(assert (and seenFunded (< best cost) (> reserve 0) (= unpaid 0)))(check-sat)(pop)
(push)(assert (and queued incumbent (= cost best) (not write) (= probe fundedKey) (= unpaid 0)))(check-sat)(pop)
