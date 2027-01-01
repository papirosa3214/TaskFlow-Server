# TaskFlow engineering

Use one separate branch per task; reuse it for all corrections until merge, use targeted checks, then open a Pull Request. After merge, let GitHub automatically delete the merged remote branch; retain protected branches, open PR branches, and unmerged work. Merge only after successful CI on the exact current revision and review. Never push directly to main. Do not bypass repository hygiene or upload databases, log files, secrets, backups, user data or generated results. Use the existing source directories and external private work and backup locations. Never rebuild or install the owner’s device from CI. Record test evidence and limits.

- При работе с Xcode, SwiftUI, предпросмотром, сборкой, симулятором или установкой прочитай [INSTRUCTIONS/XCODE.md](INSTRUCTIONS/XCODE.md) в этом репозитории на ВМ; команды Xcode выполняй на Mac; в остальных задачах не загружай эту инструкцию.
- Перед разработкой обязательно следуй [рабочему циклу через Linear в INDEX.md](INDEX.md): задача, нативная привязка всех PR, CI/ревью и итог по факту доставки.
