(set-logic ALL)
(declare-datatype Result ((ok (amount Real)) invalidLiteral emptyKey unknownTag absent))
(declare-const ref String)
(declare-const tag String)
(declare-const key String)
(declare-const scalar Bool)
(declare-const valid Bool)
(declare-const literalValue Real)
(declare-const subtotal Real)
(declare-const total Real)
(declare-const timestamp Real)
(declare-const present (Array Int Bool))
(declare-const values (Array Int Real))
(assert (ite scalar (= ref tag) (= ref (str.++ tag ":" key))))
(assert (not (str.contains tag ":")))
(define-fun readKey ((index Int)(required Bool)) Result
 (ite (select present index) (ok (select values index)) (ite required absent (ok 0.0))))
(define-fun result () Result
 (ite (= ref "subtotal") (ok @subtotalValue)
 (ite (= ref "total") (ok @totalValue)
 (ite (= ref "at") (ok @clockValue)
 (ite scalar (ite valid (ok literalValue) invalidLiteral)
 (ite (= key "") emptyKey
 (ite (= tag "meter") @meterValue
 (ite (= tag "balance") @balanceValue
 (ite (= tag "count") @countValue
 (ite (= tag "line") @lineValue
 (ite (= tag "paid") @paidValue
 (ite (= tag "var") @varValue unknownTag))))))))))))
(define-fun index () Int (ite (= tag "meter") 1 (ite (= tag "balance") 2
 (ite (= tag "count") 3 (ite (= tag "line") 4 (ite (= tag "paid") 5 (ite (= tag "var") 6 0)))))))
(define-fun required () Bool (or (= index 1) (= index 6)))
(define-fun plain () Bool (not (or (= tag "at") (= tag "subtotal") (= tag "total"))))
(define-fun lookup () Bool (and (not scalar) (distinct key "") (> index 0)))
(check-sat)
(push)
(assert (not (and
 (=> (and scalar (= tag "at")) (= result (ok timestamp)))
 (=> (and scalar (= tag "subtotal")) (= result (ok subtotal)))
 (=> (and scalar (= tag "total")) (= result (ok total)))
 (=> (and scalar plain valid) (= result (ok literalValue)))
 (= (= result invalidLiteral) (and scalar plain (not valid)))
 (= (= result emptyKey) (and (not scalar) (= key "")))
 (= (= result unknownTag) (and (not scalar) (distinct key "") (= index 0)))
 (= (= result absent) (and lookup required (not (select present index))))
 (=> (and lookup (select present index)) (= result (ok (select values index))))
 (=> (and lookup (not required) (not (select present index))) (= result (ok 0.0)))) ))
(check-sat)
(pop)
(push)(assert (and lookup (= key "a:b") (= result absent)))(check-sat)(pop)
(push)(assert (and lookup required (select present index) (= result (ok 0.0))))(check-sat)(pop)
