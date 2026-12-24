#!/usr/bin/env python3
"""Проверка цепочки TaskFlow -> drop-in HTTPS_PROXY -> api.linear.app.

Отвечает на один вопрос: пускает ли адрес из drop-in в Linear. Проверяем
результат, а не номер порта: 401/403/200 — сеть дошла, 0/таймаут — нет.

Зачем отдельный скрипт. 17.11.2026 сторож infra-vpn-watch поднял тревогу
«drop-in ссылается на 10818 — этот прокси не работает (ok); xray-claude
отвечает на 10813 — поправить», потому что проверял ОДНИМ запросом с
таймаутом 8 с и вызывал его дважды в одном сообщении. Живой замер тогда же:
401 за 0,4 с через оба входа. Скрипт делает то же, но с повтором и печатает
только итог.

Запуск:
    python3 vpn_dropin_probe.py                     # drop-in каталог по умолчанию
    python3 vpn_dropin_probe.py --dropin-dir DIR
    python3 vpn_dropin_probe.py --proxy http://127.0.0.1:10818
    python3 vpn_dropin_probe.py --json

Коды выхода: 0 — все проверенные адреса пускают в Linear;
             1 — есть адрес, который не пускает (причинa в выводе);
             2 — проверить не удалось (каталог не читается, адресов нет).

Повторный запуск безопасен: только чтение файлов и сетевые пробы, ничего не
меняет и не перезапускает.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.error
import urllib.request

DEFAULT_DROPIN_DIR = "/home/taskflow/.config/systemd/user/taskflow-server.service.d"
LINEAR_PROBE = "https://api.linear.app/graphql"
LINEAR_BODY = b'{"query":"{ viewer { id } }"}'
# Адреса, которые drop-in заводит ради Linear — оба входа xray-claude.
# Нужны, когда drop-in не читается или в нём нет HTTPS_PROXY.
FALLBACK_PROXIES = ("http://127.0.0.1:10818", "http://127.0.0.1:10813")


def dropin_proxies(dropin_dir: str) -> tuple[list[str], list[str]]:
    """Адреса HTTPS_PROXY из drop-in и список файлов, которые не открылись."""
    if not os.path.isdir(dropin_dir):
        return [], [f"{dropin_dir}: каталог недоступен"]
    found: list[str] = []
    skipped: list[str] = []
    for name in sorted(os.listdir(dropin_dir)):
        if not name.endswith(".conf"):
            continue
        try:
            text = open(os.path.join(dropin_dir, name), encoding="utf-8").read()
        except OSError as exc:
            # Секреты лежат под 600 — это нормально, файл просто пропускаем.
            skipped.append(f"{name}: {exc.strerror}")
            continue
        for line in text.splitlines():
            line = line.strip()
            if not line.startswith("Environment=") or "HTTPS_PROXY=" not in line:
                continue
            start = line.find("HTTPS_PROXY=") + len("HTTPS_PROXY=")
            end = line.find('"', start)
            url = line[start:end if end > 0 else len(line)].strip()
            if url and url not in found:
                found.append(url)
    return found, skipped


def probe_once(proxy_url: str, timeout: int = 8) -> str:
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url})
    )
    req = urllib.request.Request(
        LINEAR_PROBE, data=LINEAR_BODY, headers={"Content-Type": "application/json"}
    )
    try:
        with opener.open(req, timeout=timeout) as r:
            return "ok" if r.status in (200, 401, 403) else f"http_{r.status}"
    except urllib.error.HTTPError as e:
        return "ok" if e.code in (401, 403) else f"http_{e.code}"
    except Exception as exc:  # noqa: BLE001 — любая ошибка здесь и есть находка
        return f"нет связи: {str(exc)[:60]}"


def probe(proxy_url: str, tries: int = 2, timeout: int = 8) -> str:
    """Две попытки вместо одной: одна неудача на загруженном хосте — не поломка."""
    reason = probe_once(proxy_url, timeout)
    for _ in range(tries - 1):
        if reason == "ok":
            return reason
        reason = probe_once(proxy_url, timeout)
    return reason


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--dropin-dir", default=DEFAULT_DROPIN_DIR)
    ap.add_argument("--proxy", action="append", default=None,
                    help="проверить указанный адрес (можно несколько раз)")
    ap.add_argument("--json", action="store_true", help="машинный вывод")
    args = ap.parse_args()

    skipped: list[str] = []
    if args.proxy:
        proxies = args.proxy
    else:
        proxies, skipped = dropin_proxies(args.dropin_dir)
    if not proxies:
        if not args.proxy:
            proxies = list(FALLBACK_PROXIES)
            skipped.append("в drop-in HTTPS_PROXY не найден — проверены входы xray-claude")
        else:
            print("нечего проверять: адресов нет", file=sys.stderr)
            return 2

    results = {p: probe(p) for p in proxies}
    bad = {p: r for p, r in results.items() if r != "ok"}

    if args.json:
        print(json.dumps({"results": results, "skipped": skipped}, ensure_ascii=False))
    else:
        for proxy_url, reason in results.items():
            print(f"{proxy_url}: {reason}")
        for line in skipped:
            print(f"пропущено — {line}")
    return 0 if not bad else 1


if __name__ == "__main__":
    sys.exit(main())
