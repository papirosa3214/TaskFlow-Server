---
name: repo-search
description: Find where something lives in the codebase, or answer a question that spans many files.
triggers: find, where is, locate, search for, grep, поищи, где находится, найди
---

# Repo search

Do not read files one by one and ask the model what to read next.

1. Run ONE program that calls the search tool across the tree.
2. Collect the file:line hits, group them by file, and read only the files
   that actually matched.
3. Return a compact answer: file:line plus the relevant snippet.

If the first search is too broad, narrow it with a glob or a more specific
pattern inside the same program. Report the pattern that worked.
