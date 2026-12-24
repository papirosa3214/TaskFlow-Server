#!/usr/bin/env python3
"""Проверка цепочки TaskFlow ↔ Linear через xray-claude.

Зачем. Тревога infra-vpn-watch «прокси мёртв / Linear недоступен» приходит
ночью, а разбирать её руками долго: надо отличить (1) мигание внешней сети от
(2) протухшего конфига xray и (3) российской маршрутизации через вход 10818.
Скрипт отвечает на эти вопросы за один прогон.

Только чтение: ничего не переключает и не перезапускает.
  * по каждому входу xray-claude (10811 http / 10813 http-docker / 10818 roles)
    спрашивает Linear GraphQL → reachable / unauthorized / blocked / error;
  * печатает выходной IP через каждый вход и напрямую — для сравнения;
  * проверяет TCP-доступность адресов выходов из конфигов xray-claude.

Конфиг xray-claude лежит под правами 600 у владельца, поэтому роли он часто
недоступен. Это не повод печатать пустой список выходов и код 0: непрочитанный
конфиг — это «не проверено», то есть ошибка с ненулевым кодом. Путь можно
передать аргументом --config или переменной окружения XRAY_CLAUDE_CONFIG.

Коды: 0 — через все входы Linear достижим и выходы из конфига проверены;
      1 — есть недостижимый вход или мёртвый выход;
      2 — проверка не выполнена (конфиг не прочитан, в нём нет выходов,
          сбой запуска). Код 2 никогда не означает «всё в порядке».

Запуск:
  python3 vpn_linear_chain.py                          # для человека
  python3 vpn_linear_chain.py --json                   # машинный итог
  python3 vpn_linear_chain.py --config /path/config.json
  python3 vpn_linear_chain.py --targets 1.2.3.4:443,example.org:8443   # если конфиг нечитаем
"""
import json
import os
import socket
import ssl
import sys
import urllib.error
import urllib.request

PORTS = [10811, 10813, 10818]
LINEAR = "https://api.linear.app/graphql"
BODY = b'{"query":"{viewer{id}}"}'
EGRESS_URL = "https://api.ipify.org"
DEFAULT_CONFIG = "/home/taskflow/.config/xray-claude/config.json"
CONFIG_ENV = "XRAY_CLAUDE_CONFIG"
OK, FAIL, NOT_CHECKED = 0, 1, 2


def _opener(port):
    if port is None:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    url = "http://127.0.0.1:%d" % port
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": url, "https": url}))


def linear_state(port, timeout=12):
    req = urllib.request.Request(LINEAR, data=BODY,
                                 headers={"Content-Type": "application/json"})
    try:
        with _opener(port).open(req, timeout=timeout) as r:
            return "reachable" if r.status == 200 else "http_%d" % r.status
    except urllib.error.HTTPError as e:
        if e.code == 401:
            return "unauthorized"   # сеть дошла до Linear, токена нет — норма
        if e.code == 403:
            return "blocked"        # гео-блок: отказ самого сервиса
        return "http_%d" % e.code
    except ssl.SSLError as e:
        return "ssl_error:%s" % (e.reason or "handshake")
    except Exception as e:  # noqa: BLE001
        return "error:%s" % type(e).__name__


def egress_ip(port, timeout=10):
    try:
        with _opener(port).open(EGRESS_URL, timeout=timeout) as r:
            return r.read().decode().strip()
    except Exception as e:  # noqa: BLE001
        return "?%s" % type(e).__name__


def tcp_ok(host, port, timeout=5):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except Exception:  # noqa: BLE001
        return False


def config_path():
    """Путь к конфигу: --config PATH, затем XRAY_CLAUDE_CONFIG, затем стандартный."""
    argv = sys.argv[1:]
    for i, a in enumerate(argv):
        if a == "--config" and i + 1 < len(argv):
            return argv[i + 1]
        if a.startswith("--config="):
            return a.split("=", 1)[1]
    return os.environ.get(CONFIG_ENV) or DEFAULT_CONFIG


def outbound_targets(path):
    """Выходы из конфига. Возвращает (rows, error). error не пуст — проверка не сделана."""
    try:
        with open(path, encoding="utf-8") as f:
            cfg = json.load(f)
    except FileNotFoundError:
        return [], "файл не найден: %s" % path
    except PermissionError:
        return [], ("нет прав на чтение %s (владелец файла держит права 600): "
                    "передай путь аргументом --config или запусти от владельца файла" % path)
    except json.JSONDecodeError as e:
        return [], "не разбирается как JSON (%s): %s" % (e, path)
    except OSError as e:
        return [], "не читается (%s): %s" % (e, path)
    out = []
    for o in cfg.get("outbounds") or []:
        for v in ((o.get("settings") or {}).get("vnext") or []):
            if v.get("address"):
                out.append((o.get("tag", "?"), v["address"], int(v.get("port") or 443)))
    if not out:
        return [], "в конфиге нет ни одного выхода vnext: %s" % path
    return out, None


def explicit_targets():
    """--targets host:port,host:port — список выходов руками, когда конфиг нечитаем."""
    argv = sys.argv[1:]
    raw = None
    for i, a in enumerate(argv):
        if a == "--targets" and i + 1 < len(argv):
            raw = argv[i + 1]
        elif a.startswith("--targets="):
            raw = a.split("=", 1)[1]
    if raw is None:
        return None, None
    out = []
    for item in raw.split(","):
        item = item.strip()
        if not item:
            continue
        host, _, port = item.rpartition(":")
        if not host or not port.isdigit():
            return [], "не разобрал адрес %r, нужен host:port" % item
        out.append(("manual", host, int(port)))
    if not out:
        return [], "--targets пуст: нечего проверять"
    return out, None


def main():
    result = {"proxies": {}, "direct": {}, "outbounds": {}, "checked": {}}
    fails = 0
    unchecked = 0
    result["direct"] = {"linear": linear_state(None), "egress": egress_ip(None)}
    for port in PORTS:
        st, ip = linear_state(port), egress_ip(port)
        result["proxies"][port] = {"linear": st, "egress": ip}
        if st not in ("reachable", "unauthorized", "blocked"):
            fails += 1

    path = config_path()
    manual, manual_error = explicit_targets()
    if manual_error:
        targets, cfg_error, path = [], manual_error, "--targets"
    elif manual is not None:
        targets, cfg_error, path = manual, None, "--targets"
    else:
        targets, cfg_error = outbound_targets(path)
    rows = [{"tag": tag, "host": host, "port": port, "tcp": tcp_ok(host, port)}
            for tag, host, port in targets]
    result["outbounds"]["claude"] = rows
    result["outbounds_config"] = {"path": path, "error": cfg_error}
    result["checked"]["outbounds"] = cfg_error is None
    if cfg_error is not None:
        unchecked += 1
    else:
        fails += sum(1 for r in rows if not r["tcp"])

    code = NOT_CHECKED if unchecked else (FAIL if fails else OK)
    result["exit_code"] = code

    if "--json" in sys.argv:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        if cfg_error:
            sys.stderr.write("выходы не проверены: %s\n" % cfg_error)
        return code

    print("напрямую: linear=%s ip=%s" % (result["direct"]["linear"], result["direct"]["egress"]))
    for port, r in result["proxies"].items():
        mark = "ok" if r["linear"] in ("reachable", "unauthorized") else "FAIL"
        print("%s: linear=%s (%s) выход=%s" % (port, r["linear"], mark, r["egress"]))
    if cfg_error:
        print("выходы claude: НЕ ПРОВЕРЕНО — %s" % cfg_error)
    else:
        bad = [r for r in rows if not r["tcp"]]
        print("выходы claude (%s): выходов %d, живо %d, недоступно по TCP %d"
              % (path, len(rows), len(rows) - len(bad), len(bad)))
        for r in bad:
            print("  мёртв: %s %s:%s" % (r["tag"], r["host"], r["port"]))
    if code == NOT_CHECKED:
        print("итог: проверка НЕПОЛНАЯ (код 2), код 0 означал бы «всё проверено и пускает»")
    return code


if __name__ == "__main__":
    sys.exit(main())
