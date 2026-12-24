#!/bin/bash
# Перезапуск сервера TaskFlow — только в простое (владелец 15.11.2026):
# «нужно сделать так, что если идёт роль, чисто физически не было возможности
# рестартануть сервер».
#
# Занятость считает тот же сторож, что и отложенная выкладка
# (deploy-when-idle.py): идущие попытки ролей, очередь ролей, недоставленные
# сообщения чата, живые ходы ролей в чате (chat_live_drafts) и шаги карточек
# «в работе» со свежим пульсом.
#
#   scripts/restart-server.sh           перезапустить, если все свободны
#   scripts/restart-server.sh --wait    ждать простоя (до 30 минут) и перезапустить
#   scripts/restart-server.sh --force   перезапустить вопреки занятости; только
#                                       по прямому слову владельца, оборвёт ход
#
# Выход: 0 — перезапущено, 2 — роли работают, 3 — проверить не удалось.
set -u
SERVER="$(cd "$(dirname "$0")/.." && pwd)"
UNIT="${TASKFLOW_SERVICE_UNIT:-taskflow-server.service}"
WAIT_MIN="${TASKFLOW_RESTART_WAIT_MIN:-30}"
mode=""
for arg in "$@"; do
  case "$arg" in
    --wait) mode="wait" ;;
    --force) mode="force" ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "неизвестный параметр: $arg" >&2; exit 64 ;;
  esac
done

busy() {
  local out code
  out="$(python3 "$SERVER/scripts/deploy-when-idle.py" --busy 2>&1)"; code=$?
  if [ "$code" -eq 1 ]; then
    echo "не удалось проверить занятость: $out" >&2
    return 3
  fi
  if [ "$code" -eq 2 ]; then
    echo "$out"
    return 2
  fi
  return 0
}

if [ "$mode" != "force" ]; then
  deadline=$(( $(date +%s) + WAIT_MIN * 60 ))
  while :; do
    state="$(busy)"; code=$?
    [ "$code" -eq 0 ] && break
    [ "$code" -eq 3 ] && { echo "$state" >&2; exit 3; }
    if [ "$mode" != "wait" ]; then
      echo "перезапуск отменён: роли работают — $state"
      echo "подождать и перезапустить самой: $0 --wait"
      exit 2
    fi
    if [ "$(date +%s)" -ge "$deadline" ]; then
      echo "ждал ${WAIT_MIN} мин, всё ещё занято — $state" >&2
      exit 2
    fi
    sleep 15
  done
fi

echo "перезапускаю $UNIT ($(date +%H:%M:%S))"
systemctl --user restart "$UNIT"
sleep 3
if systemctl --user is-active --quiet "$UNIT"; then
  echo "перезапущено: $UNIT"
  exit 0
fi
echo "сервер не поднялся: проверь systemctl --user status $UNIT" >&2
exit 1
