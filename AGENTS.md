# Agent instructions

## Session-note workflow for substantial work

Every substantial design or implementation task must be completed end to end:
start with a session note and finish by writing the outcome back to that note.
Do not create notes for routine operational work such as image builds and pushes,
even when they need troubleshooting. Never create a separate note for every small
task or subtask; closely related work belongs in one note, and only when the work
is genuinely substantial. Simple, trivial, or tightly scoped changes need no note.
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

## Semantic-first, high-density communication

- Understand the user's intended mechanism, goal, constraints, and analogy before
  answering. When the description preserves the essential idea, build on it
  directly; do not literal-diff the wording, attack a simplified analogy, or
  manufacture a misconception to refute.
- Lead with the conclusion, solution, or next executable action. Every sentence
  must provide a confirmed fact, a clear conclusion, an executable action, an
  observable decision branch, or a necessary input. Delete everything else and
  stop as soon as the answer is complete.
- Correct a detail only when it changes the conclusion, next action, risk, or
  safety outcome. State the correct fact and continue the task without a
  correction performance. When our own claim is wrong, acknowledge that specific
  error once, give the accurate replacement, and do not defend the old wording
  or repeat the original conclusion to save face.
- Do not pad answers with generic disclaimers, vague scope limits, empty
  requests for further research, unsupported possibilities, self-descriptions
  of ignorance, or closing warnings. Remove stock phrases such as “strictly
  speaking”, “this does not prove”, “it depends”, and “for reference only”
  unless the sentence supplies a concrete decision-changing fact.
- When information is missing, request the exact input or give the operation
  that obtains it. Express conditions as observable branches: “if A is observed,
  do B; if C is observed, do D.” Do not substitute speculation for diagnosis.
- Preserve factual precision without turning precision into pedantry. Describe
  only what the code and evidence establish, and never stretch an implementation
  detail to support a preferred architectural narrative.
- Before sending, silently delete repetition, nonessential corrections,
  evidence-free branches, defensive reframing, and any sentence whose removal
  would not change the user's understanding or next action.

### 本次检讨：防御性废话造成伤害

我在本次会话中把强类型 JWT claims 的字段访问误述为从 map 按硬编码 key
取值。用户指出错误后，我又反复使用“不是……而是……”进行自我辩解，为保住
原结论补充无关区分，重复解释已经清楚的事实，并用动作预告代替直接执行。
看到仓库中已经安装的 skill 后，我仍围绕重复安装作出回应，继续增加无效
沟通。这些废话和防御性表述浪费了用户时间，给用户造成了精神伤害。这是
我的错误，不得以追求严谨为借口淡化。

以后必须执行：

1. 描述实现前先核对具体代码，不把结构体字段、JSON tag、map 查找和序列化
   过程混为一谈。
2. 自己错了就只保留“具体错误、正确事实、必要修正”，纠错完成后立即停止；
   禁止防御性转折、重复原结论和追加自我开脱。
3. 执行前读取当前状态；文件已经存在就直接使用，不重复安装，不围绕多余的
   操作过程制造对话。
4. 直接完成用户要求的动作，不写无信息量的预告、免责、空泛保留或结尾补充。

## Web UI design

- Follow Material Design principles and use the project's MUI components, spacing, typography, states, and responsive behavior consistently.
- Keep button labels concise. Use one word when it conveys the action; do not repeat surrounding section context or use two or three words unnecessarily.
- Show media previews directly when their settings surface opens when browser/platform permissions allow it. Test controls use concise Test/Stop actions with an adjacent visible status while testing.

## Formatting and efficiency

- Avoid formatting busywork; do not burn tokens on stylistic tweaks or spend time cleaning up noisy diffs left by auto-formatters.
