---
name: code-change
description: Make a code change and verify it, in one continuous pass.
triggers: implement, fix the bug, change, refactor, edit, сделай, исправь, почини, рефактори
---

# Code change

1. Locate the relevant code with one search program, not with repeated reads.
2. Read the target region plus its callers in the same program.
3. State the change you are making and why, in one sentence, before editing.
4. Edit.
5. Verify: run the smallest relevant test set with the bash tool.
6. If verification fails, fix and re-run. Do not report success without a
   passing run.
