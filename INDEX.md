# TaskFlow Server

## Source tree and private state

Only source, synthetic tests, configuration templates, and maintained technical instructions belong in Git. Use a separate branch, exact staged files, checks and review; no direct pushes to main. Install the local hooks with `git config core.hooksPath scripts/git-hooks` and install the pinned Gitleaks CLI; GitHub repeats the checks.

- Source: `server/src`, `server/test`, `server/scripts`, `host`, `roles`, `tools`, `.github`.
- Private instance settings: `TASKFLOW_CONFIG_DIR` (defaults to `~/.local/share/taskflow/config`).
- Database and uploads: `TASKFLOW_DATA_DIR` (defaults to `~/.local/share/taskflow/data`). Explicit `DB_PATH` and `UPLOAD_DIR` may override.
- Backups: `TASKFLOW_BACKUP_ROOT` (defaults to `~/.local/state/taskflow-backups`) with deploy, owner-commands, knowledge and manual subdirectories. Keep four automatic deploy snapshots; separate verified NAS backups are managed independently.
- Scratch checkouts, reports, output, logs, database backups and credentials must never be committed. Do not copy previous production records into test fixtures.
- The private historical repository retains recorded regression fixtures and installation-specific documentation; the public tree contains synthetic tests instead. A deployment must restore validated private configuration and database/attachment locations before switching sources.
