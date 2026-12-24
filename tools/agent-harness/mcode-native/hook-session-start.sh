#!/bin/sh
# SessionStart hook: plain text on stdout with exit code 0 is added to the
# agent's context. It runs once per session, so the cost is bounded.

cat <<'EOF'
Operating rules for this session:
- Prefer ONE program run that performs a whole batch of tool work over one
  tool call per step. A program is a single model turn.
- In a program, tools.<name>({...}) returns { ok, data } or { ok, error }.
  Filter and aggregate inside the program; print only what the answer needs.
- Use bulk primitives for exploration: search returns file:line hits,
  read_many reads several files under one budget, outline gives structure
  without file bodies.
- When a skill matches the task, load it first: it holds the procedure.
- Use one-shot tool calls only when you must see an intermediate result to
  decide the next step.
EOF

exit 0
