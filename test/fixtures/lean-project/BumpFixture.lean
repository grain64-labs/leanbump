import Mathlib.Data.Int.Bitwise

/-!
The project the leanbump repository's own CI bumps on a GitHub-hosted runner
(.github/workflows/verify.yml). It is pinned to Mathlib v4.35.0 and uses `Int.bit_coe_nat`,
which Mathlib v4.36.0 renamed to `Int.bit_natCast` and kept as a deprecated alias. Bumped to
v4.36.0 with no model key, leanbump should move the pin, rewrite the name from the compiler's
deprecation notice, and commit one green release.
-/

theorem BumpFixture.bit_cast (b : Bool) (n : ℕ) : Int.bit b n = Nat.bit b n :=
  Int.bit_coe_nat b n
