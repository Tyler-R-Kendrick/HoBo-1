(define-fun cmpRow ((a Bool)(b Bool)(x Real)(y Real)(i Real)(j Real)) Real
 (let ((leftEstimated a)(rightEstimated b)(leftId i)(rightId j)
       (impl_sort (let ((lhs x)(rhs y)) @sort))) @order))
(define-fun fits ((estimated Bool)(amount Real)) Bool
 (let ((total amount)) (and estimated @budget)))
(define-fun earlier () Real
 (cmpRow thirdEstimated leftEstimated otherCost lhs thirdId leftId))
(define-fun distant () Real
 (cmpRow thirdEstimated rightEstimated otherCost rhs thirdId rightId))
(define-fun reverseOrder () Real
 (cmpRow rightEstimated leftEstimated rhs lhs rightId leftId))
(check-sat)
(push)
(assert (not (and
 (= order (cmpRow leftEstimated rightEstimated lhs rhs leftId rightId))
 (= order (- reverseOrder))
 (= (= order 0) (and (= leftId rightId) (= leftEstimated rightEstimated)
                     (or (not leftEstimated) (= lhs rhs))))
 (= (cmpRow leftEstimated leftEstimated lhs lhs leftId leftId) 0)
 (=> (and (<= earlier 0) (<= order 0)) (<= distant 0))
 (=> (and (< earlier 0) (< order 0)) (< distant 0))
 (=> (and (distinct leftId rightId) (<= order 0))
  (and (< order 0)
       (=> rightEstimated (and leftEstimated (<= lhs rhs)
          (=> (= lhs rhs) (< leftId rightId))))
       (=> (not leftEstimated) (and (not rightEstimated) (< leftId rightId)))
       (=> (and rightEstimated (<= rhs ceiling)) (fits leftEstimated lhs))
       (=> (not (fits leftEstimated lhs)) (not (fits rightEstimated rhs)))))
 (= (fits leftEstimated lhs) (and leftEstimated (<= lhs ceiling))))))
(check-sat)
(pop)
(push)(assert (and (< earlier 0) (< order 0) thirdEstimated leftEstimated rightEstimated
 (= otherCost lhs rhs ceiling) (> ceiling 0)))(check-sat)(pop)
(push)(assert (and (< earlier 0) (< order 0) thirdEstimated (not leftEstimated) (not rightEstimated)
  (> thirdId leftId) (> otherCost lhs) (< otherCost 0) (= ceiling 0)))(check-sat)(pop)
(push)(assert (and (< earlier 0) (< order 0) (fits thirdEstimated otherCost)
 (not (fits leftEstimated lhs)) rightEstimated (= ceiling 0) (< otherCost 0))) (check-sat)(pop)
