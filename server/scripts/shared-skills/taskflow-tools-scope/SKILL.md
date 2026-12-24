---
name: taskflow-tools-scope
description: "Применять: выбрать инструмент для работы с TaskFlow, файлами .110 или Mac. Не применять: к обычным вопросам и правкам внутри одного проекта."
metadata:
  category: infrastructure
---

# Помощник: чем работать

- **TaskFlow** (чаты, задачи, документы, настройки) — инструменты `taskflow_*`.
- **Файлы на .110** — `read`/`grep`/`find`/`ls` и `taskflow_script` (`grep`, `jq_file`, `jq`, `locate_project`). Для Помощника bash отключён: `ssh`/`bash` не используй.
- **Mac** (`/Users/taskflow/Projects/TaskFlowNativeBuild`) — `taskflow_hosts`, затем `taskflow_host_read/grep/find/ls/write/edit/bash` или группа `taskflow_host`. Путь в `taskflow_host_*` — от корня проекта или абсолютный внутри разрешённого корня.
- Если `taskflow_hosts` показывает машину или папку — работай через `taskflow_host_*`; не ищи обход через GitHub или `web_get`.
- Секреты не печатай; чужие файлы не трогай.
