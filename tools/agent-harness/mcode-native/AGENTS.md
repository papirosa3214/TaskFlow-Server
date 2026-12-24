# Project rules for the agent

These rules describe HOW to work in this repository. Facts about the project
(architecture, commands, conventions) go here too; procedures that only apply
to one kind of task belong in a skill instead.

## How to work

- Batch your exploration. Prefer one program that performs the whole batch of
  tool work over a sequence of one-shot tool calls. A program is a single
  model turn; a call sequence is one turn per call.
- In a program, every tool returns { ok: true, data: {...} } or
  { ok: false, error: "..." }. A failed tool is a value, not an exception:
  keep going and report the failure at the end.
- Filter inside the program. Print only what the answer needs. Dumping raw
  tool output back into the conversation just moves the context problem.
- Use the bulk primitives for looking around: search returns file:line hits,
  read_many reads several files under one budget, outline gives structure
  without the file body.
- Load a matching skill before starting a task it covers. Skills hold the
  procedure; they are cheap to load and cheaper to follow.
- Use one-shot tool calls only when you genuinely need to see an intermediate
  result to decide the next step.

## Validation

- State the change and the reason in one sentence before editing.
- Run the smallest relevant test set. Report the real exit code and the
  failing test names.
- Never describe a green run as green when the suite was skipped.

## Facts about this repository

- Language/runtime:
- Install command:
- Test command:
- Lint command:
- Build command:
- Layout: (one line per top-level directory)
