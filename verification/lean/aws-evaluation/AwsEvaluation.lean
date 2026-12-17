import Lean

/-!
Decision model for the CPU-only evaluation host. Run with Lean 4.36.0.
Premises are committed DB versions, provider readbacks, completed queue
snapshots and authenticated receipts. The model does not assume successful
delivery, available networks or an atomic transaction spanning SSM and SQL.
Integration tests exercise the SQL, socket and Redis implementations.
-/
namespace bitovp.AwsEvaluation
set_option autoImplicit false

structure Window where
  first : Nat
  last : Nat
  revision : Nat

def contains (w : Window) (time : Nat) : Prop :=
  w.first ≤ time ∧ time < w.last

theorem oneWindow (a b : Window) (t : Nat) (ordered : a.last ≤ b.first)
    (first : contains a t) : ¬ contains b t := by
  unfold contains at *
  omega

theorem gapIsOff (a b : Window) (t : Nat) (after : a.last ≤ t) (before : t < b.first) :
    ¬ contains a t ∧ ¬ contains b t := by
  unfold contains
  omega

inductive Route where
 | discard | verify | forward
 deriving DecidableEq

-- Covers one matching bucket and prefix. A missing retained window is only
-- evidence of OFF when there is no overflow and no pending transition.
def route (uncertain : Bool) (upload : Option Nat) (current : Nat) (ext : Bool) : Route :=
  if uncertain then .verify else
  match upload with
  | none => .discard
  | some old => if old != current then .verify else if ext then .forward else .discard

theorem pendingNeverDrops (w : Option Nat) (r : Nat) (ext : Bool) :
    route true w r ext ≠ .discard := by simp [route]
theorem editsNeverHideOldExtension (old now : Nat) (changed : old ≠ now) (ext p : Bool) :
    route p (some old) now ext = .verify := by
  cases p <;> simp [route, changed]
theorem noWindowNoForward (current : Nat) (ext : Bool) :
    route false none current ext = .discard := by rfl

structure Meta where
  committed : Nat
  owner : Option Nat
  deriving DecidableEq

def commit (s : Meta) (who latest : Nat) (lock : Bool) : Meta :=
  if lock && (s.owner.isNone || s.owner == some who) && s.committed ≤ latest
  then ⟨latest,none⟩ else s

theorem staleCannotEndTransition (old mine other latest : Nat) (different : mine ≠ other)
    (lock : Bool) : commit ⟨old,some mine⟩ other latest lock = ⟨old,some mine⟩ := by
  simp [commit, different]
theorem unknownCommitPreservesGate (s : Meta) (who rev : Nat) :
    commit s who rev false = s := by simp [commit]
theorem monotone (s : Meta) (who latest : Nat) (lock : Bool) :
    s.committed ≤ (commit s who latest lock).committed := by
  unfold commit
  split
  · rename_i h
    simp at h
    exact h.2
  · exact Nat.le_refl _

-- Receiver sides of a token rollover. Before DB commit the current slot is
-- valid. After commit the staged slot is valid until promotion.
theorem tokenContinuity (old fresh : Nat) (committed promoted : Bool)
    (order : promoted = true → committed = true) :
    let accepted := if committed then fresh else old
    let primary := if promoted then fresh else old
    accepted = primary ∨ (promoted = false ∧ accepted = fresh) := by
  cases committed <;> cases promoted <;> simp_all

structure Evidence where
  pointer : Option Nat
  stamp : Option Nat
  terminal : List Nat
  created : List Nat
  -- Each Bool denotes an actual, associated START step, true iff still
  -- PENDING without a durable dispatch timestamp.
  starts : Nat → List Bool

def proven (e : Evidence) (id : Nat) : Prop :=
  (e.pointer = some id ∧ e.stamp = some id) ∨ id ∈ e.terminal ∨
  (id ∈ e.created ∧ e.starts id ≠ [] ∧ ∀ b ∈ e.starts id, b = true)

def safe (e : Evidence) (createdIds : List Nat) : Prop :=
  ∀ id, (e.pointer = some id ∨ id ∈ createdIds) → proven e id

theorem pointerDoesNotCoverSibling (e : Evidence) (ids : List Nat) (a b : Nat)
    (ptr : e.pointer = some a) (other : b ≠ a) (member : b ∈ ids)
    (ok : safe e ids) : b ∈ e.terminal ∨ b ∈ e.created := by
  rcases ok b (.inr member) with matched | term | created
  · exact False.elim (other (Option.some.inj (matched.1.symm.trans ptr)))
  · exact Or.inl term
  · exact Or.inr created.1

theorem uncertainStartBlocks (e : Evidence) (ids : List Nat) (id : Nat)
    (member : id ∈ ids) (unstamped : ¬ (e.pointer = some id ∧ e.stamp = some id))
    (unconfirmed : id ∉ e.terminal) (damage : e.starts id = [] ∨ false ∈ e.starts id) :
    ¬ safe e ids := by
  intro ok
  rcases ok id (.inr member) with matched | term | ⟨_, existsStep, all⟩
  · exact unstamped matched
  · exact unconfirmed term
  · rcases damage with missing | attempted
    · exact existsStep missing
    · cases all false attempted

inductive Phase where
 | openGate | draining | stopping | recovery | stopped
 deriving DecidableEq
inductive Event where
 | drain | fencedIdle | failed | stoppedAndRechecked | allHealthy
 deriving DecidableEq

def step : Phase → Event → Phase
 | .openGate, .drain => .draining
 | .draining, .fencedIdle => .stopping
 | .stopping, .failed => .recovery
 | .stopping, .stoppedAndRechecked => .stopped
 | .recovery, .allHealthy => .openGate
 | phase, _ => phase

theorem failedStopsStayClosed (es : List Event) (noHealth : Event.allHealthy ∉ es) :
    es.foldl step (step .stopping .failed) = .recovery := by
  change es.foldl step .recovery = .recovery
  induction es with
  | nil => rfl
  | cons e es ih =>
    simp only [List.mem_cons, not_or] at noHealth
    have stays : step .recovery e = .recovery := by cases e <;> simp_all [step]
    simp [stays, ih noHealth.2]

def retire (code : Nat) (functionError receipt : Bool) (approvals : List Bool) :=
  code == 200 && !functionError && receipt && approvals.all id

theorem noPrematureDelete (code : Nat) (error receipt : Bool) (approvals : List Bool)
    (gone : retire code error receipt approvals = true) :
    code = 200 ∧ error = false ∧ receipt = true ∧ false ∉ approvals := by
  simp [retire] at gone
  exact ⟨gone.1.1.1, gone.1.1.2, gone.1.2, gone.2⟩

inductive Work where
 | local | auto | cloud | timeline | image | preview | normalize | cleanup
 deriving DecidableEq

def permits (gpu : Option Bool) (w : Work) : Bool :=
  gpu.getD true || [Work.cloud,.timeline,.cleanup].contains w

theorem legacyUnchanged (w : Work) :
    permits none w = true ∧ permits (some true) w = true := by simp [permits]
theorem cpuBoundary (w : Work) :
    permits (some false) w = true ↔ w = .cloud ∨ w = .timeline ∨ w = .cleanup := by
  cases w <;> decide

end bitovp.AwsEvaluation
