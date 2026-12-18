(set-logic QF_LIA)
(declare-const present Bool)
(declare-const kind Int)
(declare-const hassource Bool)
(declare-const hascurrency Bool)
(declare-const hasquotedDay Bool)
(declare-const hasvalidUntilDay Bool)
(declare-const haspricePerToken Bool)
(declare-const hastokensPerDay Bool)
(declare-const currency Int)
(declare-const expectedCurrency Int)
(declare-const quoted Int)
(declare-const until Int)
(declare-const start Int)
(assert (and (<= 0 kind) (<= kind 2)))
(define-fun result () Int
 (ite @absent@ 0
  (ite @nonmetered@ 1
   (ite @missing@ 2
    (ite @currency@ 3
     (ite @validity@ 4 (ite @usage@ 5 6)))))))
(define-fun expected () Int
 (ite (not present) 0
  (ite (or (= kind 0) (= kind 1)) 1
   (ite (not (and hassource hascurrency hasquotedDay hasvalidUntilDay haspricePerToken)) 2
    (ite (distinct currency expectedCurrency) 3
     (ite (or (> quoted start) (<= until start)) 4
      (ite (not hastokensPerDay) 5 6)))))))
(define-fun valid () Bool (= result expected))
(check-sat)
(assert (not valid))
(check-sat)
