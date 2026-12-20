# Agent instructions

## Session-note workflow for substantial work

Every substantial task must be completed end to end: start with a session note
and finish by writing the outcome back to that note. Simple tasks do not require
a session note; do not create one for a trivial or tightly scoped change.
Stopping a review loop or any other subtask does not stop the task. For
substantial work, use one or more session notes as concise records:

1. **Start a new note.** Create the next numbered file in
   `.ai/memory/sessions/` (for example, `40.md`), with the usual `title` and
   `date` frontmatter. Record the request, scope, and current status.
2. **Investigate before designing.** Read the relevant implementation and
   tests. Distinguish verified facts from assumptions and initial leads. Record
   useful findings, especially anything that could change the design.
3. **Write the plan before executing it.** Put the proposed behavior,
   implementation steps, test approach, and important constraints in the note or notes.
   Do not begin a substantial implementation with the plan existing only in
   chat.
4. **Execute the plan.** Keep the note or notes current as work proceeds. Document
   material intermediate findings, review feedback, failed reproductions, and
   any plan corrections — not just the final successful path. Update the plan
   when the implementation direction changes.
5. **Validate the result.** Run the focused tests and appropriately broader
   build, lint, type, race, or integration checks. Never claim a check passed
   unless it was actually run and observed passing.
6. **Write back the outcome.** Finish the note or notes with what changed, relevant
   file references, material findings and corrections, validation outcomes, and
   remaining risks or test blind spots. Mark whether
   the work is complete, still in progress, or blocked, and record useful next
   steps when applicable.

Record intermittent failures, defects, data races, and regressions met while
testing honestly in the note: what was observed, how often it happened, and
whether it reproduces without the session's changes. When the session's own
changes are the likely cause, investigate and fix it first; whatever is not
caused by them must still be written down, so that it can be investigated and
fixed later.

The note or notes are part of the deliverable, not an optional postscript. Keep
them factual and concise enough to remain useful to the next session.
Never write running narratives, command-by-command logs, or chronological
execution diaries in notes. Record only key decisions, outcomes, and risks.

## File edits and debugging

- Change files with the agent's native file tools (`read`, `write`, `edit`,
  `apply_patch`), not with shell commands or scripts, unless there is really no
  other way. Command-line edits leave no tool-level trace, which makes them
  hard to audit and hard to recover.
- When debugging the frontend, prefer the dev server with hot reload instead
  of rebuilding the static export after every change. Build only when a build
  artifact is actually needed.
- Avoid manual host builds: they install toolchains and leave generated state
  that pollutes the host environment. Use Docker for build toolchains and
  artifacts whenever practical, including frontend exports; do not install
  build-only dependencies on the host merely to produce an image or bundle.

## Privacy and naming

- Do not disclose real names or sensitive information in repository content,
  notes, commit messages, or other project records. Do not use real-world names
  of people, companies, or commercial products; open-source or widely known
  names are exempt.
- Penalty for any recurrence: manually check every line of text in all past
  commits without scripts until you are 100% certain that no problems remain.

## Concurrency and ownership

- Treat mutex-heavy synchronization as a design defect, not a puzzle to solve by
  adding more locks. Do not build protocols out of nested mutexes, lock ordering,
  or locks held across network waits.
- For shared mutable state with multiple callbacks or lifecycles, prefer one
  actor goroutine that exclusively owns the state and receives every operation
  through a service channel. Use explicit request/reply and completion messages;
  return snapshots rather than exposing mutable state.
- Keep blocking I/O and external callbacks outside the actor. Workers report
  results back through its channel, and shutdown must drain or reject queued work
  deterministically without reintroducing hidden lock ownership.
- A small lock around one trivial, self-contained value is acceptable only when
  an actor would add no useful ownership boundary. Never extend a lock simply to
  preserve an already complicated locking scheme: refactor the ownership first.

## Code-review rules

1. Reviews must not be overly theoretical. Every reported issue must be
   reproducible or confirmed directly from the code, with concrete evidence.
2. The reviewer should make the first review round as comprehensive as possible
   to minimize review rounds and avoid repeated, endless reworks.
3. Minimize the number of review rounds; never maximize them. Seven rounds is a
   hard maximum, not a target or an expected number of rounds.
4. Use at most seven review rounds. If issues remain after the seventh round,
   the reviewer should fix them directly instead of requesting another rework.

## Web UI design

- Follow Material Design principles and use the project's MUI components, spacing, typography, states, and responsive behavior consistently.
- Keep button labels concise. Use one word when it conveys the action; do not repeat surrounding section context or use two or three words unnecessarily.
- Show media previews directly when their settings surface opens when browser/platform permissions allow it. Test controls use concise Test/Stop actions with an adjacent visible status while testing.

## Formatting and efficiency

- Avoid formatting busywork; do not burn tokens on stylistic tweaks or spend time cleaning up noisy diffs left by auto-formatters.
