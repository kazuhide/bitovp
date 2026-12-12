import Lean

namespace AisaInsights

structure Window where
  start : Int
  «end» : Int
  deriving Repr, Lean.FromJson, Lean.ToJson

def sampleAt (shot : Window) (offset : Int) : Option Int :=
  if 0 ≤ shot.start ∧ 0 ≤ offset ∧ shot.start + offset < shot.end
  then some (shot.start + offset) else none

theorem sampleAt_in_shot (shot : Window) (offset time : Int)
    (accepted : sampleAt shot offset = some time) :
    shot.start ≤ time ∧ time < shot.end := by
  unfold sampleAt at accepted
  split at accepted
  · rename_i h
    have eq : shot.start + offset = time := Option.some.inj accepted
    omega
  · contradiction

def sharedWindow (scene shot : Window) : Option Window :=
  let start := max scene.start shot.start
  let finish := min scene.end shot.end
  if start < finish then some ⟨start, finish⟩ else none

theorem sharedWindow_inside_both (scene shot window : Window)
    (accepted : sharedWindow scene shot = some window) :
    scene.start ≤ window.start ∧ shot.start ≤ window.start ∧
    window.end ≤ scene.end ∧ window.end ≤ shot.end ∧ window.start < window.end := by
  dsimp [sharedWindow] at accepted
  split at accepted
  · rename_i h
    have eq := Option.some.inj accepted
    subst window
    dsimp
    exact ⟨by omega, by omega, by omega, by omega, h⟩
  · contradiction

structure Box where
  top : Int
  left : Int
  bottom : Int
  right : Int
  deriving Repr, Lean.FromJson, Lean.ToJson

def isBox (box : Box) : Prop :=
  0 ≤ box.top ∧ box.top < box.bottom ∧ box.bottom ≤ 1000 ∧
  0 ≤ box.left ∧ box.left < box.right ∧ box.right ≤ 1000

def containsBox (outer inner : Box) : Bool :=
  decide (outer.top ≤ inner.top ∧ outer.left ≤ inner.left ∧
    inner.bottom ≤ outer.bottom ∧ inner.right ≤ outer.right)

theorem covered_box_in_frame (outer inner : Box)
    (frame : isBox outer)
    (innerH : inner.top < inner.bottom) (innerW : inner.left < inner.right)
    (protectedBox : containsBox outer inner = true) : isBox inner := by
  unfold containsBox at protectedBox
  have bounds := of_decide_eq_true protectedBox
  rcases frame with ⟨top, _, bottom, left, _, right⟩
  rcases bounds with ⟨minY, minX, maxY, maxX⟩
  exact ⟨by omega, innerH, by omega, by omega, innerW, by omega⟩

def adCandidate (boundary duration scoreThousandths : Int) : Bool :=
  decide (0 < boundary ∧ boundary < duration ∧ 500 < scoreThousandths ∧ scoreThousandths ≤ 1000)

end AisaInsights
