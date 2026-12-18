; Stream position and observation revision are independent.
(declare-datatype Row ((row (phase Int)(position Int)(rev Int)(stamp Int)(token Int))))
(define-fun roomFor ((s Row)(width Int)) Bool (<= (+ (position s) width) 9007199254740991))
(define-fun canWrite ((s Row)(observe Bool)(issue Bool)(r Int)(t Int)(e Int)) Bool
 (and (roomFor s (ite (and observe issue) 2 1))
  (ite observe (and (distinct (phase s) 2) (> r (rev s)) (>= t (stamp s)))
               (and (= (phase s) 2) (= r (rev s)) (= e (token s))))))
(define-fun advance ((s Row)(observe Bool)(issue Bool)(r Int)(t Int)(e Int)(ok Bool)) Row
 (ite (canWrite s observe issue r t e)
  (row (ite observe (ite issue 2 1) (ite ok 3 1))
       (+ (position s) 1) r (ite observe t (stamp s))
       (ite (ite observe issue ok) e 0))
  s))
