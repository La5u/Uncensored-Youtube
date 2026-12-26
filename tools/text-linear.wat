;; Two output rows per SIMD vector. Inputs and outputs are doubles at byte
;; offsets 0 and 4096. Packed row pairs follow, each beginning with two biases.
;; Keep the same groups of four products and addition order as addLinearRow.
(module
  (memory (export "memory") 1 256)
  (func (export "linear") (param $weights i32) (param $end i32) (param $inputBytes i32)
    (local $out i32) (local $x i32) (local $sum v128)
    (local.set $out (i32.const 4096))
    (loop $rows
      (local.set $sum (v128.load (local.get $weights)))
      (local.set $weights (i32.add (local.get $weights) (i32.const 16)))
      (local.set $x (i32.const 0))
      (loop $columns
        local.get $sum
        (f64x2.mul (v128.load (local.get $weights)) (v128.load64_splat (local.get $x)))
        (f64x2.mul (v128.load offset=16 (local.get $weights)) (v128.load64_splat offset=8 (local.get $x)))
        f64x2.add
        (f64x2.mul (v128.load offset=32 (local.get $weights)) (v128.load64_splat offset=16 (local.get $x)))
        f64x2.add
        (f64x2.mul (v128.load offset=48 (local.get $weights)) (v128.load64_splat offset=24 (local.get $x)))
        f64x2.add
        f64x2.add
        local.set $sum
        (local.set $weights (i32.add (local.get $weights) (i32.const 64)))
        (local.set $x (i32.add (local.get $x) (i32.const 32)))
        (br_if $columns (i32.lt_u (local.get $x) (local.get $inputBytes))))
      (v128.store (local.get $out) (local.get $sum))
      (local.set $out (i32.add (local.get $out) (i32.const 16)))
      (br_if $rows (i32.lt_u (local.get $weights) (local.get $end))))))
