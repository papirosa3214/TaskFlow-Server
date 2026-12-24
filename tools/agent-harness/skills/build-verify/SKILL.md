---
name: build-verify
description: Build the project and run the tests, reporting what actually failed.
triggers: build, test, tests, ci, verify, собери, прогони тесты, проверь
---

# Build and verify

- Run the build and the test command as a single bash call.
- If the command takes longer than a minute, run it in the background and
  check on it later instead of blocking.
- Report the real exit code and the failing test names. Never summarize a
  green run as green when the suite was skipped.
