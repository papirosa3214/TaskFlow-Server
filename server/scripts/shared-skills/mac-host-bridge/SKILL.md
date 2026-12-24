---
name: mac-host-bridge
description: "Применять: мост Mac↔сервер молчит — хост получает unauthorized, операция хоста не проходит, машина офлайн. Не применять: обычный отказ инструмента TaskFlow (tool-call-hygiene); правка кода моста без запроса."
metadata:
  category: infrastructure
---

# Мост Mac ↔ сервер

Заменяет гадание по журналам: три поломки дают похожие симптомы, различать их
надо по шагам ниже.

## Как устроено

| Часть | Где |
|---|---|
| Шлюз | сервер .110, путь `/host-ws` (`server/src/index.ts`), проверка ключа — `findMachineByToken` (`server/src/host/machines.ts`) |
| Реестр машин | таблица `machines` в `server/taskflow.db` (sqlite) |
| Хост на Mac | `/Users/taskflow/.local/share/taskflow-host`, сборка `npm run build` → `dist/` |
| Служба | LaunchAgent `com.taskflow.host` (`~/Library/LaunchAgents/`), журнал `~/Library/Logs/taskflow-host/host.err.log` |
| Ключ машины | Keychain Mac, служба `taskflow-host`, учётка `mac`; читает `host/src/keychain.ts` |
| Список операций | сервер `server/src/host/protocol.ts` (`HOST_OPERATIONS`), хост `host/src/protocol.ts` (`OP_NAMES`) + `host/src/operations/index.ts` |

Доступ с .110: `ssh mac` (Host mac → 192.0.2.102, пользователь max).

## Шаг 1. Что говорит журнал

```bash
ssh mac 'tail -20 ~/Library/Logs/taskflow-host/host.err.log'
```

| Строка в журнале | Поломка | Куда |
|---|---|---|
| `шлюз отверг хоста error=unauthorized` | ключ не признан — записи машины в реестре нет либо ключ другой | шаг 2 |
| `хост онлайн machine=…` и следом тишина | связь есть, дело в операции | шаг 3 |
| хост отвечает `хост не умеет операцию «things3»` | список операций разошёлся | шаг 3 |
| `хост не нашёл ключ в Keychain` / `ключ машины не найден` | ключа в связке нет | шаг 4 |

## Шаг 2. Реестр машин и ключ

Проверить реестр:

```bash
cd /home/taskflow/Projects/New-Todoist-live/server && sqlite3 taskflow.db \
  "select id,name,platform,token_prefix,online,revoked_at from machines;"
```

Норма — две строки: `server-110` и `mac`. Нет `mac` — ключ на Mac живёт, но
сервер его не признаёт: выпустить новый и положить в связку (шаг 4).

Выпуск ключа (ключ печатается один раз, в базе остаётся sha256):

```bash
cd /home/taskflow/Projects/New-Todoist-live/server && npx tsx scripts/issue-machine-key.ts
```

Скрипт заводит машину **с прежним id** `5a0b1b93-51e9-5e19-b51f-dff6915b0c03`:
этот id зашит в `server/scripts/task-context-hosts.json`, по нему проекты ролей
находят репозиторий на Mac. Случайный id оставил бы их без пути.

Если машина в реестре есть и не отозвана, скрипт откажет — сначала отозвать
старую запись (`DELETE /api/machines/:id` владельцем или приложением), иначе
имя занято частичным UNIQUE-индексом.

## Шаг 3. Операции хоста

Списки обязаны совпадать: `HOST_OPERATIONS` на сервере и `OP_NAMES` +
`OPERATIONS` в `host/src/`. Разошлись — сервер просит операцию, которой хост не
знает, и роль получает `хост не умеет операцию «…»`.

Проверка на месте:

```bash
cd /home/taskflow/Projects/New-Todoist-live && \
  grep -o '"[a-z_0-9]*"' server/src/host/protocol.ts | sort -u > /tmp/s.txt && \
  grep -o '"[a-z_0-9]*"' host/src/protocol.ts | sort -u > /tmp/h.txt && diff /tmp/s.txt /tmp/h.txt
```

Правка файла операции — это ДВЕ правки: сам файл в `host/src/operations/` и
строка в `OP_NAMES` + запись в `OPERATIONS`. Без второго сборка соберётся, а
операция не дойдёт.

Перенос новой версии на Mac и пересборка:

```bash
cd /home/taskflow/Projects/New-Todoist-live && \
  rsync -a --exclude node_modules --exclude dist host/src/ mac:/Users/taskflow/.local/share/taskflow-host/src/ && \
  ssh mac 'export PATH=/Users/taskflow/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin; \
    cd /Users/taskflow/.local/share/taskflow-host && npm run build && \
    launchctl kickstart -k gui/501/com.taskflow.host && sleep 5 && \
    tail -3 ~/Library/Logs/taskflow-host/host.err.log'
```

Свои изменения хоста переносить в репозиторий (`host/`), а не оставлять только
в рабочей копии на Mac: так операция Things3 и потерялась — файл был на Mac, а
в сборку из репозитория не попадал.

## Шаг 4. Ключ в связке ключей Mac

Из SSH-сессии записать в связку НЕЛЬЗЯ: `security add-generic-password` даёт
`User interaction is not allowed` (rc=36). Рабочий приём — разовая задача launchd
в GUI-сессии владельца:

```bash
ssh mac 'cat > /tmp/tf-key.sh <<EOF
#!/bin/sh
exec > /tmp/tf-key.out 2>&1
security add-generic-password -U -a mac -s taskflow-host -D user \
  -j "taskflow-host: ключ машины для шлюза TaskFlow" -w "<ключ>" && echo add_ok
V=\$(security find-generic-password -a mac -s taskflow-host -w)
[ "\$V" = "<ключ>" ] && echo verify_match || echo verify_mismatch
launchctl kickstart -k gui/501/com.taskflow.host && echo kickstart_ok
EOF
chmod 700 /tmp/tf-key.sh
cat > ~/Library/LaunchAgents/com.taskflow.key.plist <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.taskflow.key</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>/tmp/tf-key.sh</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
PL
launchctl bootout gui/501/com.taskflow.key 2>/dev/null || true
launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.taskflow.key.plist
sleep 6; cat /tmp/tf-key.out
launchctl bootout gui/501/com.taskflow.key 2>/dev/null || true
rm -f ~/Library/LaunchAgents/com.taskflow.key.plist /tmp/tf-key.sh'
```

Проверять «есть ли ключ» правильно так: `rc=36` — запись есть, но требуется
взаимодействие; `rc=44` — записи нет вовсе. Пустой stdout при rc=0 — ключ пуст.

После срабатывания задачи удалить её и сам скрипт из `/tmp`: ключ не должен
оставаться в файлах. Ключ в чат и в отчёты не вставлять.

## Проверка, что всё ожило

```bash
cd /home/taskflow/Projects/New-Todoist-live/server && sqlite3 taskflow.db \
  "select name,online,last_seen_at from machines;"   # mac online=1 — связь есть
```

Затем вызвать рабочую операцию (для Помощника — `things_today`) и убедиться,
что данные приходят штатным путём. Если дела пришлось читать напрямую по SSH из
базы Things3 (`~/Library/Group Containers/JLMPQHK86H.com.culturedcode.ThingsMac/…`),
это признак, что мост лежит, а не что «Things3 так и работает».
