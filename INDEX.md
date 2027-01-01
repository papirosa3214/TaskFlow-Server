# TaskFlow Server

## Source tree and private state

Only source, synthetic tests, configuration templates, and maintained technical instructions belong in Git. Use a separate branch, exact staged files, checks and review; no direct pushes to main. Install the local hooks with `git config core.hooksPath scripts/git-hooks` and install the pinned Gitleaks CLI; GitHub repeats the checks.

- Source: `server/src`, `server/test`, `server/scripts`, `host`, `roles`, `tools`, `.github`.
- Private instance settings: `TASKFLOW_CONFIG_DIR` (defaults to `~/.local/share/taskflow/config`).
- Database and uploads: `TASKFLOW_DATA_DIR` (defaults to `~/.local/share/taskflow/data`). Explicit `DB_PATH` and `UPLOAD_DIR` may override.
- Backups: `TASKFLOW_BACKUP_ROOT` (defaults to `~/.local/state/taskflow-backups`) with deploy, owner-commands, knowledge and manual subdirectories. Keep four automatic deploy snapshots; separate verified NAS backups are managed independently.
- Scratch checkouts, reports, output, logs, database backups and credentials must never be committed. Do not copy previous production records into test fixtures.
- The private historical repository retains recorded regression fixtures and installation-specific documentation; the public tree contains synthetic tests instead. A deployment must restore validated private configuration and database/attachment locations before switching sources.

## Рабочий цикл через Linear — решение владельца 29.12.2026

Linear — единое место управления разработкой, не просто список задач и не второй Git. GitHub хранит код и выполняет CI.

1. До изменений найди существующую задачу `MAK-XXX` в нужном проекте или создай одну по реальному поручению. Уточни границы, установи `In Progress`. Не дублируй задачу для каждого шага и репозитория.
2. Используй идентификатор задачи в названии отдельной ветки, коммитах и заголовке PR. После публикации PR проверь в Linear карточку задачи и нативно привяжи PR (не ограничивайся обычной ссылкой в комментарии). Для нескольких PR используй одну карточку и связь «contributes»; «closes» — только если слияние действительно завершает всё поручение.
3. В Linear следи за состояниями PR, результатами CI, журналами ошибок и ревью. Исправляй причину сбоя, повторяй проверку только при необходимости и проверяй точный текущий SHA. Если операция Linear недоступна или не гарантирует проверку именно нужного SHA, используй штатный GitHub-инструмент с соответствующей проверкой и синхронизируй результат обратно в Linear.
4. В карточке оставляй краткие русскоязычные комментарии: что изменилось, подтверждённые проверки, ссылки на PR, известные ограничения и следующий шаг. `In Review` — работа ждёт проверки/приёмки, `Done` — фактически выполнены условия поручения. Слияние, развёртывание сервера и установка клиента — разные факты; не выдавай один за другой.
5. Если Linear недоступен или исчерпан лимит, сообщи об этом и получи одно согласование исключения для поручения. После восстановления привяжи существующие PR к задаче, не создавая дублей. Не обходить защиту ветки, обязательные CI/ревью или требования к развёртыванию и установке. Не публикуй секреты, личные данные и закрытые материалы в открытых PR.
