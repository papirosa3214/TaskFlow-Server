# TaskFlow engineering

Make changes on a separate branch, use targeted checks, then open a Pull Request. Merge only after successful CI on the exact current revision and review. Never push directly to main. Do not bypass repository hygiene or upload databases, log files, secrets, backups, user data or generated results. Use the existing source directories and external private work and backup locations. Never rebuild or install the owner’s device from CI. Record test evidence and limits.

- При работе с Xcode, SwiftUI, предпросмотром, сборкой, симулятором или установкой прочитай **TaskFlowNativeBuild/docs/XCODE-CHECKS.md** в каноническом репозитории на Mac; в остальных задачах не загружай эту инструкцию.
