@split
(declare-const parts Int)
(declare-const first String)
(declare-const joined String)
(define-fun pieces ((n Int)(a String)(b String)(p Int)(t String)(k String)) Bool
 (and (>= n 0) (= (= n 0) (= p (- 1))) (= a t) (= b k)))
(define-fun partsAfter () Int (+ parts (ite separator 1 0)))
(define-fun firstAfter () String (ite (and (= parts 0) (not separator)) (str.++ first token) first))
(define-fun joinedAfter () String
 (ite (> parts 0) (str.++ joined (ite separator ":" token)) ""))
(assert (pieces parts first joined colon tag key))
(push)
(assert (not (and
 (pieces 0 "" "" (- 1) "" "")
 (pieces partsAfter firstAfter joinedAfter nextColon nextTag nextKey))))
(check-sat)(pop)
(push)(assert (and separator (> parts 1) (distinct joinedAfter "")))(check-sat)(pop)
(reset)
@operand
(declare-const guard Bool)
(assert (=> scalar (= key "")))
(define-fun typed () Bool (or (= ref "at") (= ref "total") (= ref "subtotal")))
(define-fun named () Bool (and (distinct key "") (> index 0)))
(define-fun permitted () Bool
 (or (not guard) typed (and scalar valid)
 (and named (or (not (or (= index 1) (= index 6))) (select present index)))))
(define-fun row () Real (ite (select present index) (select values index) 0.0))
(define-fun symbolic () Real
 (ite (= ref "at") timestamp
 (ite (= ref "total") total
 (ite (= ref "subtotal") subtotal
 (ite (and scalar valid) literalValue (ite named row 0.0))))))
(push)
(assert (or (distinct permitted (or (not guard) ((_ is ok) result)))
 (and guard permitted (distinct result (ok symbolic)))))
(check-sat)(pop)
(push)(assert (and guard permitted (= tag "var") (= key "a::") (distinct symbolic 0.0)))(check-sat)(pop)
(push)(assert (and guard permitted (= tag "balance") (= key ":") (not (select present index))))(check-sat)(pop)
(push)(assert (and (not guard) permitted (= result absent)))(check-sat)(pop)
(push)(assert (and guard (not permitted) (= result emptyKey)))(check-sat)(pop)
