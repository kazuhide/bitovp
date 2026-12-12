import Lean.Data.Json

open Lean

namespace bitovp.FileQc

/-- Half-open media interval, measured on a normalized integer millisecond timeline. -/
structure Interval where
  startMs : Nat
  endMs : Nat
  deriving Repr, Inhabited, BEq, DecidableEq, FromJson, ToJson

/-- Whitespace removed by ECMAScript trim, including the line terminators. -/
def isFileQcWhitespace (c : Char) : Bool :=
  let n := c.toNat
  c.isWhitespace || n == 0x000B || n == 0x000C || n == 0x00A0 || n == 0x1680 ||
    (0x2000 ≤ n && n ≤ 0x200A) || n == 0x2028 || n == 0x2029 ||
    n == 0x202F || n == 0x205F || n == 0x3000 || n == 0xFEFF

def nonblank (value : String) : Bool :=
  value.toList.any fun c => !isFileQcWhitespace c

inductive Severity where
  | INFO | WARN | ERROR | FATAL
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

inductive Direction where
  | INTAKE | OUTPUT
  deriving Repr, BEq, DecidableEq, FromJson, ToJson

end bitovp.FileQc
