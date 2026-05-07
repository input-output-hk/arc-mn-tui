# QA Strategy Discussion

## QA and Testing Strategies for This Codebase

> [!NOTE]
> Let's discuss QA and testing strategies for this codebase. I'd like to take a specification-driven approach, maybe even a hypothesis-driven one. Discuss how specification-, hypothesis-, and test-driven QA differ and what their pros and cons are for this codebase. Feel free to add a couple of other approaches that are highly relevant. Take into account that the code is 100% LLM-generated and hasn't been reviewed at all by a human. The human interaction has been guidance, questioning, and a lot of hands-on testing to reveal bugs. Is it feasible to reverse-engineer the codebase into a succinct specification? I'd like maybe to even take a Hoare-based approach where invariants, preconditions, and postconditions are specified, but in natural language. Or would specifying in Lean even be feasible? Anyway, let's have a broad-ranging discussion before we pursue any of these approaches. We want to minimize the human labor involved while maximizing coverage.

### The Core Problem With LLM-Generated Code

Before comparing approaches: the fundamental risk profile here is different from human-written code. LLM code tends to be *locally plausible but compositionally wrong* — individual functions look reasonable, but state machines, ordering constraints, and resource lifecycle are where it goes wrong. Every bug found so far confirms this pattern:

- Mnemonic cache clearing: logic was inverted but looked syntactically correct
- Dust pre-seeding: plausible operation (`restore()`) with a wrong semantic assumption
- UTXO staleness in sweep: each piece was correct; the composition was wrong
- False-success log in parallel loops: classic "log before check" transposition

This means test suites that test individual functions in isolation will give false confidence. The dangerous bugs live at the *seams between components*. Any QA strategy that doesn't specifically target compositional behavior is inadequate.

---

### Approach Comparison

#### Test-Driven Development (TDD)

Classically you write tests before code. Retrospectively applied to existing LLM code, it degrades into **characterization testing** — you're documenting what the code does, not what it should do. If the code has a subtle bug, the test encodes the bug. For LLM code this is actively harmful: it gives you a test suite that passes while providing almost no safety. The UTXO staleness bug would have passed a characterization test on `executeSweep` because the test would have observed the buggy behavior and called it correct.

**Verdict for this codebase:** Low value as a standalone approach. High risk of false assurance.

#### Specification-Driven Testing

You write a specification of what the system *should* do (independently of the implementation), then test against it. The specification is the ground truth; the code is a candidate implementation.

**Pros:**

- Forces separation between "what" and "how"
- Catches bugs TDD would miss (tests can falsify the code)
- For LLM code: the spec is not contaminated by the implementation's assumptions

**Cons:**

- Writing the spec is human labor
- Spec can be wrong or incomplete
- For a codebase with heavy external dependencies (blockchain), it's hard to test against a real spec without mocking

**For this codebase:** The executor's statement semantics are quite well-defined and could be specified independently. `design-history.md` is halfway to a spec already. Reverse-engineering the spec from the code is feasible and worthwhile — the architecture is clean enough that the spec wouldn't be much longer than the code.

#### Property-Based / Hypothesis Testing

Rather than specifying full behavior, you identify *invariants* and *properties* that must hold for any input, then generate thousands of random inputs to try to falsify them. Python's Hypothesis, JavaScript's fast-check.

**Pros:**

- Finds edge cases humans wouldn't enumerate
- Low human labor per bug found once properties are identified
- Properties are often much easier to state than full specs
- Excellent for parsers, serializers, arithmetic

**Cons:**

- Hard to define good properties for stateful, effectful systems without a model
- Needs mocking for external dependencies
- Doesn't help if your property statement is wrong

**Highly applicable here to:**

- `parseAmount` / `formatDust` / `parseDustAmount` — round-trip properties, boundary conditions
- YAML parser — parsing should be invertible through the text serializer
- String interpolation — idempotence, scope isolation
- Semaphore logic — concurrency invariants (never exceeds max, always releases)
- `preSeedSyncState` — output is structurally valid, public keys are correctly swapped

The semaphore case is particularly interesting: property-based testing with simulated concurrent callers could verify that `_syncSlotsInUse` never exceeds `MAX_CONCURRENT_SYNCS` and that every acquire is eventually matched by a release.

#### Hoare-Logic / Contract-Based (Natural Language)

You annotate each significant function with preconditions, postconditions, and invariants. Not necessarily formal — English is fine as a first pass.

**Example:**

```
startAndSync(instance, network):
  Pre:  instance.keys are valid; network is reachable
  Post: instance.facade !== null
        instance.synced === true
        instance.balances reflects current on-chain state
        sync slot is released (even on failure)
Inv:   _syncSlotsInUse ∈ [0, MAX_CONCURRENT_SYNCS] at all times
```

**Pros:**

- Extremely good at revealing gaps — writing the contract often reveals the bug
- Natural language contracts can be turned into runtime assertions cheaply
- They serve as documentation that humans can review
- They make the LLM's implicit assumptions explicit and checkable
- Directly addresses the compositional failure mode

**Cons:**

- Still requires human effort to write
- Natural language contracts can be ambiguous
- Runtime assertions add overhead; some postconditions are hard to assert cheaply

**For this codebase:** This is high-leverage work. The bugs found so far would all have been caught by contracts:

- "sync slot must be released on failure path" → the original code lacked the `releaseSyncSlot()` in the catch block
- "sweep must read fresh balances before building" → postcondition of balance read requires `isSynced` emission after any prior transaction
- "mnemonic cache re-index must preserve entries at lower indices" → postcondition on `removeWallet`

#### Formal Verification (Lean/Coq)

You encode the semantics of the system formally and produce machine-checked proofs.

**Pros:**

- Absolute correctness for what is proven
- Forces complete precision

**Cons for this codebase:**

- The IO-heavy parts (wallet facades, WebSocket, indexer) are essentially impossible to model faithfully in Lean without enormous shim infrastructure
- The pure parts (DSL semantics, parser, executor logic) *are* formalizable, but the effort is enormous relative to the codebase maturity
- Lean proofs age poorly against a rapidly evolving codebase
- The main bugs found so far are in the effectful layer, which is exactly where Lean gives the least leverage

**Verdict:** Not worthwhile now. If the DSL semantics stabilize and the project matures, formalizing the operational semantics of the executor (minus IO) could be interesting. But the effort/value ratio is poor at this stage.

#### Model-Based Testing

You build a simplified *model* of the system's state machine and use it to generate test sequences. The executor is essentially an AST interpreter with a state machine underneath (wallets move through states: unloaded → syncing → synced → submitting).

**Pros:**

- Very directly targets the compositional failures that are the main risk
- Can generate long scenario sequences that expose ordering bugs
- The state machine model is simpler than the implementation

**Cons:**

- Requires a working mock of the wallet/network layer
- Non-trivial to set up

**For this codebase:** Possibly the highest-value approach after mocking is in place. The executor's parallel/defer/for logic is the most complex part and the most likely source of remaining bugs.

---

### Feasibility of Reverse-Engineering a Specification

Yes, and it's more feasible here than in most codebases. Three factors help:

1. **The architecture is clean.** The DSL has a well-defined AST; the executor is a clean tree-walk. There's clear separation between parsing, execution, and wallet I/O.

2. **`design-history.md` exists.** It documents intent. The gap between intent and implementation is exactly what a spec exercise reveals.

3. **The statement semantics are composable.** You can write a spec for each statement type independently, then specify how `for`/`parallel`/`defer` compose them. The full spec would be maybe 5–10 pages.

The reverse-engineering process would also be auditable: you read each executor function, state what it should do, then ask "does the code actually do this?" That question has already found bugs (the sweep staleness, the false-success log).

---

### Recommended Strategy (Minimum Labor, Maximum Coverage)

Given that the code is LLM-generated, untested, and evolving, a layered approach in roughly this order:

**Layer 1 — Contracts (highest leverage, least infrastructure)**
Write Hoare-style pre/postconditions for the ~15 most important functions as structured comments. Start with the wallet lifecycle (`startAndSync`, `refreshSync`, `sendTokens`, `executeSweep`) and the executor control flow (`executeFor`, `executeParallel`, `executeDefer`). This takes a few hours and will likely expose 2–3 more bugs just from the exercise of writing them.

**Layer 2 — Property-based tests for pure functions**
Set up fast-check and write properties for the parser, amount arithmetic, interpolation, and serialization round-trips. These run instantly, require no mocking, and will cover code paths that hands-on testing never reaches. Probably 1–2 days of work for substantial coverage of the pure layer.

**Layer 3 — Mocked executor tests**
Build a thin mock of the wallet functions (returning canned responses) and write scenario-level tests that exercise the executor's control flow: parallel barrier behavior, defer LIFO ordering, error propagation, variable interpolation in loops. This is where the model-based approach becomes applicable.

**Layer 4 — Contract enforcement as runtime assertions**
Convert the natural-language contracts from Layer 1 into actual runtime assertions (debug-mode only). These fire during hands-on testing and immediately localize failures.

**What to skip for now:** TDD (wrong risk model for LLM code), Lean (wrong maturity stage), full formal spec (premature). Revisit Lean if the DSL semantics need to be proven correct for regulatory or audit purposes.

The key insight is that for LLM-generated code, *specification work comes before test work* — you need to know what "correct" means independently of the code before you can test meaningfully.

## Using LLMs Across the QA Pipeline: Contamination and Division of Labor

> [!NOTE]
> How can I use an LLM for developing the specification/contracts vs writing tests vs writing the implementation? I'm concerned about cross-contamination between LLM sessions and other sorts of "incest". For example, should I use Claude for writing the code but Gemini for testing, and have both able to read the specification? Which artifacts should be hidden from which sessions? Make this discussion a new H2.

### The Contamination Problem

The concern is well-founded and deeper than it first appears. There are two distinct contamination vectors:

**In-context contamination:** If the implementation is in the LLM's context window when writing the spec or tests, the model will rationalize rather than evaluate. It will write a spec that describes what the code does, not what the code should do. It will write tests that test the code's actual behavior — bugs included. The sweep staleness test would have passed; the false-success log would have passed; the mnemonic cache clearing would have passed.

**Training-prior contamination:** More subtle and harder to eliminate. If the same model family writes both the code and the tests, it may reproduce the same reasoning patterns even across fully isolated sessions with no shared context. The model has a "prior" over what correct code looks like, and if that prior is wrong in a specific way, it will be wrong in both the implementation and the tests. This is the "incest" problem: the tests aren't independent witnesses to correctness — they share the same cognitive ancestry as the code.

A concrete example: the sweep bug was a missing `refreshSync` call before reading balances. A model that wrote the sweep implementation might — even in a clean session — write a test that prepopulates `instance.balances` with the right value, because that's what feels natural. The test passes, the bug remains.

---

### Isolation by Role

The pipeline should treat each artifact as having a different trust relationship to the implementation:

| Artifact                      | May see implementation? | May see spec?        | Authorship                                  |
| ----------------------------- | ----------------------- | -------------------- | ------------------------------------------- |
| **Specification / contracts** | No                      | N/A (it is the spec) | Human-guided LLM (no code context)          |
| **Tests**                     | No                      | Yes                  | Different model or isolated session         |
| **Implementation**            | Yes (prior code)        | Yes                  | Claude (continuity matters here)            |
| **Adversarial review**        | Yes                     | Yes                  | Different model, explicitly hostile framing |
| **Runtime assertions**        | Yes                     | Yes                  | Same as implementation                      |

The critical invariant: **nothing that is supposed to verify correctness should be written in a context that includes the thing it is verifying.**

---

### Same Model vs Different Models

Using two different model families (e.g., Claude for implementation, Gemini for testing) gives real independence in the presence of training-prior contamination, but it's not a panacea. The stronger controls are contextual (what's in the session), not model-choice. A Gemini session handed the full implementation will rationalize just as Claude does.

That said, model diversity does add value in specific cases:

- **Adversarial review:** A different model challenging the implementation is more likely to approach it with fresh assumptions. "Does this code correctly implement the spec?" is a good question to ask a model that didn't write the code and hasn't seen it being built.
- **Property generation:** Different models will generate different edge cases. Running both Claude and Gemini on "what inputs could break this function?" and taking the union is better than either alone.
- **Specification drafting:** Using a model that has never touched the codebase to write the spec from the design intent documents avoids rationalization entirely.

For routine test-writing against a clear spec, model choice matters less. If the spec is precise enough, any capable model will write equivalent tests.

---

### Recommended Information Flow

```
Design intent (design-history.md, CLAUDE.md, human description)
    │
    ▼
[Session A: spec-writer — no implementation in context]
    │  Produces: natural-language contracts per function/statement
    ▼
Specification document
    │                          │
    ▼                          ▼
[Session B: test-writer    [Session C: adversarial reviewer
 different model preferred;  different model; given spec only;
 sees spec, NOT code]        asked "what could go wrong?"]
    │                          │
    ▼                          ▼
Test suite ◄──────────────── Edge case inventory
    │
    ▼
[Session D: implementation — Claude, sees spec + tests + prior code]
    │
    ▼
Implementation
    │
    ▼
[Session E: audit — any model; sees spec + tests + implementation;
 asked "find inconsistencies between these three artifacts"]
```

Sessions A and B should be the most information-restricted. Session E is the only one that should see all three artifacts simultaneously, and its explicit job is to find contradictions among them.

---

### What to Withhold and Why

**Keep implementation away from spec-writing sessions.** The spec should be derivable from the design intent and the interface types alone. If you find yourself needing to read the implementation to write the spec, that's a signal the design intent documentation is incomplete — fix that instead.

**Keep implementation away from test-writing sessions.** Tests written against the spec are independent witnesses. Tests written against the implementation are just paraphrases of the implementation. The distinction is everything.

**Keep tests away from the implementation session, or treat them as a contract to satisfy rather than output to explain.** If Claude is writing implementation and has access to the tests, it should be in "make the tests pass" mode, not "explain why the tests are wrong" mode. Frame it as: "here are the requirements expressed as tests; implement to satisfy them."

**The spec should be visible everywhere, but it should be written first.** It is the single source of truth. Every other artifact is either an expression of the spec (tests) or a candidate implementation of the spec (code).

---

### The Audit Session as a Forcing Function

Perhaps the highest-leverage use of an LLM in this pipeline is the audit session: a fresh session given the spec, the tests, and the implementation simultaneously, with the explicit prompt "find places where the implementation violates the spec, and find places where the tests fail to catch those violations."

This session can catch two categories of failure:

1. **Implementation bugs:** code that violates a spec contract
2. **Test gaps:** spec contracts not covered by any test

The model doesn't need to run the tests — it can reason about both at the spec level. And because it's looking for contradictions rather than generating code, there's less opportunity for rationalization.

The sweep staleness case is instructive: the spec would say "before building a transaction, the wallet's balances must reflect all confirmed on-chain state." An audit session reading the spec, the (absent) test for this, and the implementation would find the gap immediately.

---

### Human Checkpoints

With minimum human labor, the human's role becomes:

1. **Validate the spec** — the spec is short (5–10 pages), human-readable, and is the one document that must be correct. Human review of the spec is the highest-leverage human action in the entire pipeline.
2. **Triage audit findings** — the audit session will produce a list of potential inconsistencies; the human decides which are real bugs vs spec ambiguities.
3. **Extend design intent** — as the system evolves, the human provides new design decisions that feed Session A.

The human never needs to review the implementation or the test suite in detail — those are verified against the spec by the process itself.

---

### Can Claude Be Trusted Not to Look?

> [!NOTE]
> If I tell Claude not to look at the `src/` folder, for example, when responding to me, how certain can I be that it didn't cheat? Do I have to isolate that folder via filesystem constraints (permissions, mount bindings, etc.)?

The honest answer: you cannot be certain. And the problem is layered in ways that make "don't look" instructions progressively weaker as a guarantee.

#### What the instruction actually enforces

When told "don't read `src/`", Claude will not call the Read tool on those files. This is behavioral compliance, not technical enforcement. There is no cryptographic proof, no audit log you can inspect, and no way to distinguish "Claude complied" from "Claude complied and happened to already know." The instruction is a soft constraint on tool use, not a hard constraint on cognition.

More concretely: if you tell me not to read `src/` in this session, I won't. But I have already read large portions of `wallet.ts` and `executor.ts` earlier in this conversation. That content is in my context window and I cannot un-read it. The instruction arrives too late.

#### The layers of the problem

**Layer 1 — In-session context.** Everything read during a conversation persists in the context window for the rest of the session. Telling me not to read a file after I've already read it is ineffective. The contamination already happened.

**Layer 2 — Cross-session memory.** `MEMORY.md` is stored on the local filesystem at a path keyed to the project directory (`~/.claude/projects/-work/memory/MEMORY.md`). Claude Code loads it at the start of **every** session that runs in the same project directory, regardless of session ID. Session IDs identify individual conversations; they do not create separate memory namespaces. A "fresh session" means no conversation history — it does not mean fresh memory. Any spec-writing session opened in `/work` will already have my accumulated architectural knowledge in context before the first message is sent. Filesystem permissions on `src/` do nothing to prevent this.

**Layer 3 — Training-prior knowledge.** Even with no context, no memory, and no file access, I may reproduce the same reasoning patterns as the implementation because we share training data. This cannot be prevented by any runtime constraint. It is the residual contamination floor.

#### Filesystem constraints as genuine enforcement

Filesystem permissions and mount bindings do give you Layer 1 enforcement: if Read physically cannot open a file, the contamination cannot enter the context window. This is real and worth doing for high-stakes separation.

Practical options in this environment (Nix container with project in `/work`):

- **Unix permissions:** `chmod 000 src/` before starting the spec-writing session, restore afterward. Simple, auditable via `ls -la`.
- **Bind mounts / overlays:** Mount only `design-history.md`, `CLAUDE.md`, `src/ast.ts` (types only, no implementation), and `schema/dsl.json` into the spec-writing session. Everything else absent.
- **Separate container or user:** Run the spec-writing session in a container where `src/` is simply not present. The strongest option.
- **Separate repository checkout:** Spec-writing session works from a checkout that contains only documentation and interface definitions, with implementation files deleted.

These prevent Layer 1 contamination from new reads within the session. They do not prevent Layer 2 (memory) or Layer 3 (training prior).

#### Defeating Layer 2: memory isolation

`MEMORY.md` is shared by all sessions in the same project directory — "fresh session" does not help. Options:

- **Different project directory:** Run the spec-writing session from e.g. `/work/qa-workspace` so it maps to a different project path and loads a blank memory. This is the cleanest option. The directory need only contain the spec inputs (design docs, AST type definitions); no implementation files.
- **Rename/remove `MEMORY.md`** before the session, restore it after. Blunt but effective if a separate directory is inconvenient.
- **Separate environment entirely:** Different machine, user account, or container with a clean `~/.claude`. Maximum isolation, most friction.

#### What "good enough" looks like in practice

For this codebase, a pragmatic isolation strategy would be:

1. **For spec-writing:** Open Claude Code from a separate project directory (e.g. `/work/qa-workspace`) containing only `design-history.md`, `CLAUDE.md`, `src/ast.ts` (type definitions are interface, not implementation), and `schema/dsl.json`. This gives a blank `MEMORY.md` and no path to `src/`. Do not start this session from `/work`.

2. **For test-writing:** Gemini or a new Claude session (no prior conversation history), same filesystem restrictions as spec-writing. Provide only the spec document.

3. **Verification of compliance:** The only audit you can do is inspect the tool call log in the session — Claude Code's interface shows every Read call made. If no Read calls hit `src/`, Layer 1 compliance is confirmed. This is visible in the UI.

4. **Accept residual contamination:** Layers 2 and 3 are not fully eliminable without using a completely separate model with no project context. Acknowledge this and compensate by making the human spec-review step more careful — the spec is the thing that must be correct, and it's short enough to read critically.

#### The audit trail you do have

Claude Code's tool use is visible in the conversation. Every Read, Grep, and Glob call is shown. This means you can retrospectively verify that a session didn't read `src/` by reviewing the tool calls made. It's not a cryptographic guarantee, but it's a meaningful audit capability — analogous to reviewing shell history. If the spec-writing session shows no tool calls into `src/`, you have reasonable (not absolute) confidence in Layer 1 isolation.

**Bottom line:** For the spec-writing session in particular, filesystem constraints are worth the small effort. Remove or restrict `src/` from the session's accessible scope, verify via the tool call log, and accept that training-prior contamination is a residual irreducible risk that model diversity (Gemini for testing) partially mitigates.

## Fragment Specification: Keys Screen — Wallet Selection

> [!NOTE]
> Even though we aren't running in an isolated session, let's experiment with creating a small/fragment specification for part of the TUI. The wallet-selection aspect of the Keys screen is a good first example. Here is a rough narrative of ingredients. Please formulate it as a natural-language "specification" Hoare contract.
> 
> - The up and down arrow keys highlight exactly one of the rows in the list of wallets. Include specification for edge cases like the user pushes up/down on the first/last wallet in the list.
> - Pressing enter on a highlighted wallet activates that wallet by first (if it is encrypted) prompting for the decryption password and then loading its sync cache and indicates this as a solid dot.
> - Include specification for the edge case where the list is empty.
> - For a non-empty list, exactly one wallet is highlighted and exactly one wallet is active.
> - When the Keys screen is newly displayed, the active wallet is highlighted.
> - User input is blocked and that blocking is indicated visually while the cache is loaded.
> - What are we missing here?
> 
> *(follow-up)* Would it be feasible to make this even more succinct with some sort of symbolic representation that is concise but still easily parsable and usable by a human?

### Notation

Transitions use `[guard] trigger → s'; effects` where `s'` is the new `step` value and effects are comma-separated state assignments. `—` means no change to state beyond `step`.

---

### State

```
W      wallets[]      ordered list, |W| ≥ 0
c      cursor         index of highlighted row  (ℕ)
a      activeIndex    index of active wallet    (ℕ)
s      step           list | unlock(i) | working(i) | error

Per wallet i:
  K(i)   cached       mnemonic in session cache
  E(i)   encrypted    mnemonic encrypted on disk
  A(i)   addresses    derived addresses, or ∅

Derived (not stored):
  active(i)      ≡  i = a
  highlighted(i) ≡  i = c

Shorthand:
  |W|            wallets.length
  clamp(n)       max(0, min(n, |W|−1))
  accessible(i)  ¬E(i) ∨ K(i)
  locked(i)       E(i) ∧ ¬K(i)
  persist        write a to on-disk config
```

---

### Invariants

```
I1  cursor bounds      c = clamp(c)                      (|W|=0 ⇒ c=0 by convention)
I2  active bounds      |W|>0 ⇒ a = clamp(a)
I3  unique highlight   cursor is a single scalar
I4  unique active      activeIndex is a single scalar
I5  non-interference   op targeting i must not mutate K(j), E(j), A(j), name(j) for j≠i
```

I5 catches the historical delete-all-mnemonics bug: removing wallet `i` must re-index the cache (shift entries at indices `>i` down by one), not clear it.

---

### Transitions

```
[—]                       Screen entry    → list;       c ← a (if |W|>0, else c←0)
[s=list]                  ↑               → list;       c ← clamp(c−1)
[s=list]                  ↓               → list;       c ← clamp(c+1)
[s=list, |W|=0]           Enter           → list;       —
[s=list, accessible(c)]   Enter           → list;       a ← c, persist
[s=list, locked(c)]       Enter           → unlock(c);  passphrase field focused, nav suspended
[s=unlock(i), pw=""]      Submit          → unlock(i);  —
[s=unlock(i), pw≠""]      Submit          → working(i); spinner shown, all input blocked
[s=working(i)]            Async success   → list;       K(i)←true, a←i, c←i, persist
[s=working(i)]            Async failure   → error;      —
[s=error]                 Any key         → list;       —
[s=unlock(i)]             Escape          → list;       —
[s=working(i)]            Escape          → list;       — (see G1: race with async)
```

Navigation does not wrap at list boundaries: `clamp(−1)=0`, `clamp(|W|)=|W|−1`.

---

### Visual encoding

```
active(i)         prefix ●
¬active(i)        prefix ○
highlighted(i)    bold, cyan text
A(i) = ∅          address column: yellow placeholder
s = working(i)    spinner replaces input; key handling suppressed (except G1)
```

---

### Gaps and open questions

**G1 — Escape during `working`.** Input is blocked by spec, but Escape currently resets `step` to `list` while the async is in flight; completion then fires unconditionally. Options: (a) suppress Escape in `working` — simplest, recommended; (b) Escape cancels async — requires abort mechanism not yet present; (c) allow race — completion checks `s=working(i)` before committing.

**G2 — Partial async failure.** If decryption succeeds but sync fails, `K(i)←true` but `a` is unchanged. Next Enter skips the passphrase but wallet is not active. The spec should name this intermediate state and define recovery.

**G3 — Cursor and active index after deletion of wallet `i`.** Must satisfy I5 for `j≠i`. After deletion, surviving wallet at former index `j>i` moves to `j−1`. Required adjustments:

```
c ← clamp(c − (c > i ? 1 : 0))
a ← clamp(a − (a > i ? 1 : 0))
```

**G4 — Cursor and active index after wallet addition.** New wallet appended at `|W|−1`: `c ← |W|−1`, `a ← |W|−1` (new wallet becomes highlighted and active).

**G5 — Address derivation during unlock.** If `A(i)=∅` before unlock, a successful async operation should populate `A(i)` for the current network. This belongs in a separate address-derivation spec section.

## Scaling the Notation to the Rest of the Codebase

> [!NOTE]
> Start an H2 with an assessment of whether and to what extent the succinct specification we just created for the wallet-selection would work for the rest of the TUI, the DSL/REPL, and the core. How long might that specification be?

### What the notation actually is

The compact format is essentially **labelled transition system (LTS) semantics plus invariants**: a set of named state variables, a set of guards-and-effects, and a set of cross-cutting invariants that must hold between every pair of transitions. This formalism is domain-agnostic. Any subsystem that can be characterised as "some state that changes in response to events or operations" fits the format — which is almost everything.

The only parts that genuinely resist it are:

- **Grammars and parsers** — better expressed as a PEG/BNF + well-formedness predicates.
- **Algebraic identities** — round-trip properties, commutativity, and boundary conditions for pure functions (`parseAmount`, `formatDust`, string interpolation) are more naturally written as equations or `∀ x. P(x)` properties than as transitions.
- **Network-layer effects** — "transaction is on-chain" involves an external state machine (the blockchain) that the spec can reference but cannot fully specify.

For everything else the notation adapts without friction, though the meaning of "trigger" shifts by domain:

| Domain       | "Trigger" meaning                         |
| ------------ | ----------------------------------------- |
| TUI          | User key press or async event arrival     |
| DSL executor | Statement type being executed             |
| Core wallet  | API call (sendTokens, startAndSync, etc.) |

---

### TUI (remaining screens)

The TUI is a pure state-machine domain. The Keys screen spec is typical; the other screens follow the same pattern.

**Dashboard** — Mostly read-only display driven by RxJS sync emissions. State variables: `syncState`, `balances`, `chainTip`, scroll offset per balance list. Triggers: sync emission (async), ↑/↓ scroll, screen entry/exit. Visual encoding rules dominate. No passphrase flow. Simpler than Keys.

**Designate screen** — Richer than Keys: UTXO list (multi-page), a confirmation sub-flow (select UTXO → confirm → submit), async designation operation, and a loading state analogous to `working(i)`. The G1/G2 gap classes (Escape race, partial async failure) recur here. Slightly larger than Keys.

**App routing** — A small screen-level state machine: `screen ∈ {dashboard, keys, designate, ...}`, transitions on Tab/key-chord, invariant that exactly one screen is active. Small.

**Estimated TUI total: ~270 lines**

```
Keys screen (complete):      ~80 lines
Dashboard:                   ~65 lines
Designate screen:           ~100 lines
App routing + global keys:   ~25 lines
```

---

### DSL / Executor

This domain shifts from user-triggered to execution-triggered transitions. The "trigger" is the statement type being evaluated; the "state" is the `ExecutionContext` (wallets map, tx map, contracts map, deferred-step stack, loop variable bindings). The format still works but the notation's `[guard] trigger → s'; effects` line becomes:

```
[guard] execute(StmtType)  → ctx';  ctx'.wallets[name] ← …, ctx'.txs[name] ← …
```

**Statement semantics** — Each of the ~18 statement types needs pre/postconditions. Most are simple (3–5 lines each): `comment`, `logging`, `import`, `new-wallet`, `inspect`, `inspect-contract`. A few are heavier: `send`, `sweep`, `wait`, `designate`, `dedesignate`, `deploy`, `call`.

**Control flow** — `for`, `parallel`, and `defer` are compositional and need their own section. `parallel` requires a barrier postcondition. `defer` requires LIFO ordering and "runs even on failure" guarantees. These are the most semantically complex parts of the DSL and the most likely source of remaining bugs — they deserve careful treatment, probably 30–40 lines.

**Error handling annotations** — `on_fail`, `retry`, `delay`, `backoff` are orthogonal modifiers that wrap any statement. They form a small sub-state-machine (attempt counter, backoff timer) that composes with every other transition.

**String interpolation** — `{var}` substitution in string fields is a pure function; better expressed as equations than transitions.

**REPL** — The REPL loop is itself a small state machine (idle → parsing → executing → idle, with error recovery). The line-oriented text syntax → AST mapping is a grammar concern, not a transition concern.

**Estimated DSL/executor total: ~360 lines**

```
ExecutionContext definition:          ~25 lines
Per-statement semantics (18 types):  ~200 lines  (~11 lines average)
for / parallel / defer composition:   ~40 lines
Error annotation sub-machine:         ~30 lines
REPL loop state machine:              ~25 lines
String interpolation (equations):     ~20 lines (different sub-format)
Parser well-formedness (grammar):     ~20 lines (different sub-format)
```

---

### Core wallet

The core is an async lifecycle state machine with two independent semaphores. It maps cleanly.

**Wallet lifecycle** — Each `WalletInstance` moves through states: `unloaded → syncing → synced → (submitting ↔ synced)`. `startAndSync` and `refreshSync` are the primary transitions; `sendTokens`, `sweep`, `designateForDust`, `dedesignateFromDust` are submitting-phase transitions. Pre/postconditions are well-defined: balance preconditions, facade-not-null postconditions, slot-released postconditions.

**Semaphores** — The sync slot and submit slot are each a two-variable state machine (`slotsInUse`, `waiters[]`) with acquire/release transitions and a single invariant (`slotsInUse ≤ MAX`). Clean, small.

**Balance extraction** — Pure function; algebraic properties (sum is correct, token filtering is correct) rather than transitions.

**Estimated core total: ~130 lines**

```
WalletInstance state machine:    ~40 lines
sendTokens / sweep / designate:  ~50 lines
Sync semaphore:                  ~20 lines
Submit semaphore:                ~20 lines
```

---

### Full-codebase estimate

```
TUI                  ~270 lines
DSL / executor       ~360 lines
Core wallet          ~130 lines
─────────────────────────────
Total                ~760 lines
```

For reference, the Keys screen spec is 80 lines and covers one screen with 13 transitions, 5 invariants, and 5 gaps. The full 760-line estimate covers a system with roughly 100 transitions total, 25–30 invariants, and a comparable number of gaps. At this density the spec is comfortably human-reviewable in a single sitting.

---

### Caveats and honest limits

**The notation does not cover the blockchain.** Postconditions like "transaction is confirmed on-chain" are real effects of `sendTokens` but lie outside the local state machine. The spec can state them as obligations — `Post: ctx.txs[name].status = submitted` — without being able to verify them.

**Gaps are the most valuable part.** Every domain above will generate its own gap list (analogous to G1–G5 for Keys). The gap list for `parallel` and `defer` is likely to be the longest and most important: concurrency, LIFO ordering under failure, interaction with semaphores. Writing those gaps is where bugs will be found, not just documented.

**The spec is a living document.** The DSL is still evolving (the text-syntax REPL is partially implemented; contract operations are sparsely tested). The spec should be written per-module as each module stabilises, not as a single batch exercise.

## LLM Test Generation from a Symbolic Specification

> [!NOTE]
> Assess how difficult it would be for an LLM to create appropriate tests (property-based, unit, e2e, etc.) from a symbolic specification like we used for the example. How auditable would this be?

### The core advantage: spec density

The compact notation creates an unusually direct path from spec to test. Each transition line is already almost a test case:

```
[s=list]  ↑  →  list;  c ← clamp(c−1)
```

translates to: *given a state where `s=list` and `c=k`, pressing ↑ should produce a state where `s=list` and `c=clamp(k−1)`*. An LLM doesn't need to interpret prose or infer intent — the guard, trigger, successor state, and effect are each a distinct field it can slot into a test template. This is qualitatively different from generating tests from a prose specification, where the LLM must extract structure before it can write tests.

---

### Difficulty by test type

**Transition unit tests — low difficulty, high quality.**
Each of the 13 transition rows maps directly to one or more test cases. The LLM can enumerate them systematically: one positive test per row (state satisfies guard, trigger fires, check next state and effects), plus negative tests for mismatched guards (Enter while `s=unlock(i)` should not activate the wallet). Coverage is countable: a reviewer can verify that every row has at least one test by inspection. Expected LLM accuracy without human review: high.

**Invariant property tests — medium difficulty.**
Each `Ix` assertion becomes a `fc.property(stateArb, transition, () => checkInvariant(state'))` pattern. The assertion itself is easy to write from the spec. The harder part is the *state generator* (`stateArb`): the LLM must produce an arbitrary valid screen state, which requires knowing what "valid" means for the component's internal representation. If the component stores `cursor` and `activeIndex` as React state integers, the generator is trivial. If they're derived from a more complex data structure, the LLM may generate states that can't actually occur, producing tests that pass vacuously. The I5 non-interference invariant is the trickiest: it requires generating states with multiple wallets and verifying that no operation mutates a wallet other than its target.

**Gap coverage — high difficulty, low reliability.**
The gaps section (G1–G5) identifies underspecified behaviors. By definition, no test can be mechanically derived from a gap — the spec explicitly says the behavior is unresolved. An LLM given only the spec will either skip gaps entirely or make an assumption about which resolution is correct and write tests that encode that assumption. G1 (Escape race during `working`) requires concurrency test infrastructure; G2 (partial async failure) requires mock injection at the mnemonic-decryption boundary. Both need human decisions before tests can be written.

**Visual encoding tests — medium difficulty.**
The five visual-encoding lines each describe a rendering condition. The LLM can generate snapshot or assertion tests if given a test renderer. For an Ink/React component the test renderer exists (`ink-testing-library` or similar), but the LLM needs to know how to drive it. The main risk is that the LLM writes tests that check the wrong observable (e.g., checking text content rather than the bold/cyan attribute, or checking the wrong row index).

**End-to-end tests — high difficulty.**
E2E tests for a terminal UI require driving the actual REPL or component through simulated keypresses and reading the rendered output. The spec is not sufficient on its own: the LLM also needs the component API, the test harness setup, and knowledge of how Ink renders to a buffer. Without this infrastructure the LLM produces tests that look correct but cannot run. The spec contributes guard/trigger/effect knowledge; the rest must come from context about the test environment.

---

### Auditability

The compact notation makes auditing unusually tractable for the well-specified parts.

**Coverage is countable.** The spec has exactly N transition rows. You can mechanically check whether N test cases exist. A simple traceability matrix — spec rows on one axis, test function names on the other — lets a reviewer verify coverage in minutes rather than reading through paragraphs of prose.

**Tests can be annotated with spec citations.** Each test can carry a comment citing the exact spec line it exercises:

```
// [s=list, accessible(c)] Enter → list; a ← c, persist
it('Enter on accessible wallet sets activeIndex and persists', ...)
```

A reviewer verifies the test by reading the spec line and asking: does the test body check each named effect? This is a much faster review cycle than matching test intent against prose documentation.

**State vs derived-state traps are visible.** The spec distinguishes stored state (`c`, `a`, `s`, `K(i)`) from derived state (`active(i) ≡ i=a`, `highlighted(i) ≡ i=c`). An LLM may write tests that assert on derived state (e.g., "wallet 2 is highlighted") rather than stored state (e.g., "`cursor = 2`"). These are equivalent, but a reviewer checking against the spec will notice the mismatch in what is directly observable.

**Effect completeness is checkable.** A transition like `[s=list, accessible(c)] Enter → list; a ← c, persist` has two effects: an in-memory mutation (`a ← c`) and a side-effect (`persist` = write to disk). An LLM might assert only one. The spec line forces the reviewer to ask: does the test check both? This cross-check is only practical because the effect list is explicit and brief.

---

### Where the approach breaks down

**Infrastructure gap.** The most significant blocker is that most tests require a harness: a mock wallet loader for `working(i)` transitions, async event simulation for the Escape race, a component renderer for visual encoding. The spec says what the behavior should be; it says nothing about how to drive the component under test. An LLM generating tests without context about the harness produces plausible-looking but unrunnable stubs. This is a spec-to-test gap that no notation can close — it requires implementation knowledge.

**Guards are positive, not exhaustive.** The spec lists the guards under which each trigger has defined behavior. It does not enumerate every invalid combination. An LLM may miss that Enter while `s=working(i)` should be a no-op (input blocked), because that case appears only in the visual encoding section and G1, not as an explicit transition row. A human reviewing the generated tests would not know to look for this unless they read the entire spec, not just the transitions table.

**The gaps section requires design decisions.** G1–G5 cannot be tested until they are resolved. If the LLM is given the spec and asked to generate tests, the gaps section should be given to a separate session with the explicit instruction to produce a list of questions for the human designer, not to generate tests. Generating tests for unresolved gaps bakes in assumptions that may be wrong.

---

### Practical workflow

Given these constraints, the highest-value workflow is:

1. **LLM generates transition tests and invariant property tests** from the spec in a session that has the spec but not the implementation. These cover the well-specified behavior and are highly auditable via the traceability matrix.
2. **Human resolves gaps** — G1 through G5 produce explicit design decisions, which are appended to the spec as resolved postconditions.
3. **LLM generates gap tests** in a second pass once the gaps are resolved.
4. **Human writes the harness** (or provides it to the LLM as context), then the LLM fills in the infrastructure calls in the generated stubs.
5. **Audit via traceability matrix** — a human or a third LLM session verifies that every spec row has a corresponding test and that each test's assertions match the spec's stated effects.

The symbolic notation doesn't eliminate the infrastructure problem or the gap-resolution problem. What it does is make the well-specified part of test generation nearly mechanical, and make the resulting tests reviewable against a spec that fits on one screen.
