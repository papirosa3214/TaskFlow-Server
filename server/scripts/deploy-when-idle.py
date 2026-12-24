#!/usr/bin/env python3
"""Отложенная выкладка сервера TaskFlow: «новый серверный код в main → дождаться,
пока все отработают → пересобрать, перезапустить, проверить» (владелец 13.10.2026).

Роли работают внутри процесса сервера, поэтому ни одна роль не может выкладывать
сама — перезапуск оборвал бы её ход и чужие. Этот сторож живёт снаружи
(systemd `taskflow-deploy-idle.timer` будит его раз в 2 минуты, `…path` —
сразу при появлении нового коммита в main: loose-ссылка, packed-refs или
локальный main; 14.11.2026 timer остался без периодичности — выкладка и
тревога молчали, см. docs/watchers.md):

1. Подтянуть `main` с GitHub (`git fetch` + fast-forward) — источник правды
   теперь GitHub (AGENTS.md: «всё идёт на GitHub», решение 05.10.2026).
   Только fast-forward: если локальный main ушёл вперёд, ничего не трогаем.
2. В рабочем дереве .110 (ветка main) есть коммиты после последней выкладки,
   и они трогают `server/` — иначе ничего не делаем.
3. Тихо: нет идущих попыток ролей (живой heartbeat за 10 минут), запусков в
   очереди ролей (следующий шаг плана ждёт там) и недоставленных сообщений в
   очереди чата. Никто не работает — выкладка сразу, без паузы.
4. Резервная копия базы → `tsc --noEmit` (ошибка — выкладки нет, сервер
   работает на старом) → сборка `dist` → `systemctl --user restart` →
   `/api/health` = 200.
5. Итог — владельцу в «Состояние системы» (уведомление deploy_watch), НЕ
   карточкой. Сервер не поднялся — ещё и Telegram (приложение тогда молчит).
   Одна тревога на коммит; «висит больше суток» — раз в суток.

Состояние: ~/.local/state/taskflow-deploy/ (deployed — выложенный коммит).
Реестр: docs/watchers.md, раздел «Отложенная выкладка сервера».
"""
import json, os, re, sqlite3, subprocess, time, urllib.error, urllib.request, uuid
from datetime import datetime

# Путь к живому дереву — от самого скрипта, а не константой (30.11.2026).
# Раньше здесь стояло ~/Проекты/New-Todoist: после переименования каталога в
# New-Todoist-live сторож искал базу по несуществующему пути, отвечал
# «unable to open database file» и не мог ни выложить, ни проверить занятость.
# Молчащая поломка приборa — ровно то, от чего заводится сторож.
_SCRIPT = os.path.abspath(__file__)
REPO = os.environ.get("TASKFLOW_REPO") or os.path.dirname(os.path.dirname(os.path.dirname(_SCRIPT)))
SERVER = os.path.join(REPO, "server")
# TASKFLOW_DB — только для проверок: сторож и страж перезапуска должны
# уметь работать по копии базы, не трогая живую.
DB = os.environ.get("TASKFLOW_DB") or os.environ.get("DB_PATH") or os.path.join(os.environ.get("TASKFLOW_DATA_DIR") or os.path.join(os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "taskflow", "data"), "taskflow.db")
STATE = os.path.expanduser("~/.local/state/taskflow-deploy")
BACKUP_DIR = os.path.realpath(os.path.join(os.environ.get("TASKFLOW_BACKUP_ROOT") or os.path.join(os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"), "taskflow-backups"), "deploy"))

def ensure_backup_dir():
    if os.path.commonpath([os.path.realpath(REPO), os.path.realpath(BACKUP_DIR)]) == os.path.realpath(REPO):
        raise ValueError("Backup directory must be outside the Git repository")
    os.makedirs(BACKUP_DIR, mode=0o700, exist_ok=True)
    os.chmod(BACKUP_DIR, 0o700)
    return BACKUP_DIR

DEPLOYED = os.path.join(STATE, "deployed")
SEND = os.path.expanduser("~/.claude/skills/notify-telegram/send.sh")
HEALTH = "http://127.0.0.1:3001/api/health"
# Источник правды — GitHub (AGENTS.md, решение владельца 05.10.2026).
# «origin» — локальный Gitea в Docker, он умирает вместе с машиной и бэкапом
# не является; GitHub переживает смерть .110.
GITHUB_REMOTE = "github"
# Этот файл пишет само приложение при смене моделей на экране настроек.
# Его правка — живая настройка, а не чужая незаконченная работа: выкладку
# не держит. fast-forward всё равно не перезапишет её (git откажет сам).
RUNTIME_WRITTEN = "server/scripts/role-routing.yaml"


def log(msg):
    print(f"{datetime.now():%Y-%m-%d %H:%M:%S} {msg}", flush=True)


# Потолок владельца (30.11.2026): 3 минуты на любую команду, стандарт — 60 с.
# 600 и 900 с прятали зависший скрипт: он «работал» вместо того, чтобы упасть.
def sh(*cmd, cwd=REPO, timeout=60):
    return subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout)


def state(name, value=None):
    path = os.path.join(STATE, name)
    if value is None:
        return open(path).read().strip() if os.path.exists(path) else ""
    with open(path, "w") as f:
        f.write(value)


def tree_dirty(scope="."):
    """Есть ли незакоммиченные правки, кроме файла, который пишет приложение."""
    status = sh("git", "status", "--porcelain", "--", scope, f":(exclude){RUNTIME_WRITTEN}")
    return bool(status.stdout.strip())


def sync_from_github():
    """Only deploy an exact freshly fetched GitHub main. Never push local commits."""
    fetch = sh("git", "fetch", "--quiet", GITHUB_REMOTE, "main", timeout=120)
    if fetch.returncode:
        log("GitHub недоступен — выкладку не начинаю")
        return False
    local = sh("git", "rev-parse", "HEAD").stdout.strip()
    remote = sh("git", "rev-parse", f"{GITHUB_REMOTE}/main").stdout.strip()
    if not remote or not local:
        return False
    if local == remote:
        return True
    if sh("git", "merge-base", "--is-ancestor", remote, local).returncode == 0:
        log(f"{GITHUB_REMOTE}/main отстаёт от локального main — нужен PR, выкладку не начинаю")
        return False
    if tree_dirty():
        log("рабочее дерево грязное — не обновляю из GitHub")
        return False
    merge = sh("git", "merge", "--ff-only", f"{GITHUB_REMOTE}/main", timeout=120)
    if merge.returncode:
        log(f"fast-forward с GitHub не прошёл: {(merge.stderr or '').strip()[:160]}")
        return False
    actual = sh("git", "rev-parse", "HEAD").stdout.strip()
    if actual != remote:
        log("HEAD не совпадает с проверенным GitHub main — выкладку не начинаю")
        return False
    log(f"подтянут GitHub: {local[:8]} → {remote[:8]}")
    return True


def telegram(text):
    """Только когда сервер лёг: приложение тогда ничего не покажет."""
    try:
        sh("bash", SEND, text, timeout=60)
    except Exception as e:
        log(f"Telegram не ушёл: {e}")


def notify(text):
    """Владельцу в «Состояние системы» (notifications, тип deploy_watch) —
    не карточкой: тревоги сторожей не засоряют доску (владелец 13.10.2026)."""
    try:
        con = sqlite3.connect(DB, timeout=30)
        owner = con.execute("SELECT id FROM users WHERE role='owner' AND COALESCE(archived,0)=0 ORDER BY created_at LIMIT 1").fetchone()
        if owner:
            con.execute("INSERT INTO notifications (id, user_id, type, task_id, text, actor_id) VALUES (?,?,?,?,?,NULL)",
                        (str(uuid.uuid4()), owner[0], "deploy_watch", None, text))
            con.commit()
        con.close()
    except Exception as e:
        log(f"уведомление не записано: {e}")
        telegram(text)


TERMINAL_CHAT_QUEUE_STATUSES = ("done", "failed", "superseded")

# Срок жизни доставки в очереди чата (минуты). Та же величина, что и на
# сервере (TASKFLOW_CHAT_DELIVERY_TTL_MIN): доставка, которую никто не
# забрал, старше порога считается мёртвой и НЕ держит выкладку.
# 21.10.2026 (карточка 568a2b93): очередь чата держала выкладку 31,6 часа —
# три строки, которые никто не забирал.
CHAT_DELIVERY_TTL_MIN = int(os.environ.get("TASKFLOW_CHAT_DELIVERY_TTL_MIN", "60"))
# Аренда хода: живой ход подтверждает себя раз в минуту. `picked` старше
# аренды — оборванный ход, выкладку он держать не должен.
CHAT_DELIVERY_LEASE_MIN = int(os.environ.get("TASKFLOW_CHAT_DELIVERY_LEASE_MIN", "5"))


def pending_chat_deliveries(con, ttl_minutes=CHAT_DELIVERY_TTL_MIN,
                            lease_minutes=CHAT_DELIVERY_LEASE_MIN):
    """Недоставленные доставки, которые ещё могут быть выполнены.

    `pending` ждёт ответа, поэтому живёт до общего срока жизни.
    `picked` держит выкладку только пока жива аренда: живой ход обновляет
    её раз в минуту, а оборванный — нет. Иначе одна мёртвая запись
    останавливает выкладку на час (карточка 568a2b93).
    """
    query = (
        "SELECT count(*) FROM chat_message_queue WHERE "
        "(status='pending' AND julianday(updated_at) >= julianday('now', ?)) OR "
        "(status='picked' AND julianday(updated_at) >= julianday('now', ?))"
    )
    return con.execute(
        query,
        (f"-{ttl_minutes} minutes", f"-{lease_minutes} minutes"),
    ).fetchone()[0]


RECHECK_SEC = 30


def recheck():
    """Выкладка ждёт: разбудить себя один раз позже.

    Сторож будят таймер (раз в 2 минуты) и path (новый коммит в main). Повтор
    здесь нужен для непустой очереди: пока роли заняты, проход кончается ничем,
    и без явного повтора выкладка ждала бы следующего тика таймера. При пустой
    работе повтор не назначается.
    """
    unit = f"taskflow-deploy-recheck-{uuid.uuid4().hex[:8]}"
    result = sh(
        "systemd-run", "--user", "--collect", f"--on-active={RECHECK_SEC}",
        f"--unit={unit}",
        "systemctl", "--user", "start", "taskflow-deploy-idle.service",
    )
    # Повтор уже назначен — это норма; иное значит, что выкладка может зависнуть.
    if result.returncode != 0 and "already" not in result.stderr:
        log(f"повтор проверки не назначился: {result.stderr.strip()[:200]}")


def pending_role_jobs(con, ttl_minutes=CHAT_DELIVERY_TTL_MIN):
    """Запуски ролей, которые ещё будут выполнены: так видно следующий шаг плана.

    `running` держит выкладку только пока жива аренда, ждущие — до срока жизни:
    мёртвая строка не должна останавливать выкладку (карточка 568a2b93).
    """
    return con.execute(
        "SELECT count(*) FROM role_run_jobs WHERE "
        "(status IN ('queued','retry_wait') AND julianday(updated_at) >= julianday('now', ?)) OR "
        "(status='running' AND julianday(lease_expires_at) > julianday('now'))",
        (f"-{ttl_minutes} minutes",),
    ).fetchone()[0]


def live_chat_turns(con, fresh_minutes=10):
    """Живые ходы ролей в чате.

    Черновик хода (`chat_live_drafts`) обновляется раз в секунду, пока роль
    работает. Без этой проверки выкладка шла посреди хода: 15.11.2026 сервер
    перезапустился в 15:24 UTC, когда помощник в чате 337a6217 собирал правку,
    и его ход умер молча. Владелец: «нужно сделать так, чтобы если идёт роль,
    физически не было возможности рестартнуть сервер».

    Строка `running` без свежего обновления — осиротевшая (процесс умер), её
    не считаем: иначе выкладка не прошла бы никогда.
    """
    return con.execute(
        "SELECT count(*) FROM chat_live_drafts "
        "WHERE status='running' AND julianday(updated_at) > julianday('now', ?)",
        (f"-{fresh_minutes} minutes",),
    ).fetchone()[0]


def live_plan_steps(con, fresh_minutes=10):
    """Шаги карточек «в работе» со свежим пульсом — роль работает сейчас."""
    return con.execute(
        "SELECT count(*) FROM subtasks "
        "WHERE done=0 AND agent_state='in_progress' AND agent_heartbeat_at IS NOT NULL "
        "AND julianday(agent_heartbeat_at) > julianday('now', ?)",
        (f"-{fresh_minutes} minutes",),
    ).fetchone()[0]


def busy():
    """Кто работает прямо сейчас. Пустой словарь — можно перезапускать."""
    con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    try:
        return {
            "attempts": con.execute(
                "SELECT count(*) FROM attempts WHERE ended_at IS NULL AND heartbeat_at > datetime('now','-10 minutes')",
            ).fetchone()[0],
            "jobs": pending_role_jobs(con),
            "queue": pending_chat_deliveries(con),
            "chat_turns": live_chat_turns(con),
            "steps": live_plan_steps(con),
        }
    finally:
        con.close()


def healthy(wait=90):
    deadline = time.time() + wait
    while time.time() < deadline:
        try:
            if urllib.request.urlopen(HEALTH, timeout=5).status == 200:
                return True
        except Exception:
            pass
        time.sleep(3)
    return False


def owner_api_healthy(timeout=15):
    """Проверить не только процесс, а живой путь владельца по HTTP.

    Было: проба открывала `/api/sessions/root` и читала снимок сессии. Маршрут
    удалён вместе с моделью сессий (30.11.2026), проба получала 404 и объявляла
    КАЖДУЮ выкладку проваленной — уже после перезапуска, с тревогой владельцу.

    Теперь проверяются те же свойства на действующем API и только чтением:
    LAN-вход выдаёт JWT → список чатов отдаётся (база и права на месте) → лента
    и пилюля первого чата читаются. Модель и инструменты не запускаются.
    """
    base = HEALTH.removesuffix("/api/health")

    def call(method, path, token=None):
        headers = {
            "Accept": "application/json",
            "X-TaskFlow-Client": "ios-native",
        }
        if token:
            headers["Authorization"] = f"Bearer {token}"
        data = b"{}" if method == "POST" else None
        if data is not None:
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(base + path, data=data, headers=headers, method=method)
        with urllib.request.urlopen(request, timeout=timeout) as response:
            if response.status != 200:
                raise RuntimeError(f"{path}: HTTP {response.status}")
            return json.loads(response.read())

    try:
        try:
            auth = call("POST", "/api/auth/lan")
        except urllib.error.HTTPError as error:
            # LAN-вход выключен (TASKFLOW_LAN_NO_AUTH=0): маршрут по коду
            # отвечает 404, «как будто его нет». Это не поломка выкладки:
            # health проверяется отдельным вызовом.
            if error.code == 404:
                log("проба владельца пропущена: LAN-вход выключен, проверено только health")
                return True
            raise
        token = auth.get("token")
        if not isinstance(token, str) or not token:
            return False
        chats = call("GET", "/api/threads", token)
        items = chats.get("chats") if isinstance(chats, dict) else None
        if not isinstance(items, list):
            return False
        if not items:
            # Пустая база — это не поломка сервера: чатов может не быть вовсе.
            return True
        chat_id = items[0].get("id")
        if not isinstance(chat_id, str) or not chat_id:
            return False
        call("GET", f"/api/threads/{chat_id}/messages?limit=1", token)
        call("GET", f"/api/threads/{chat_id}/composer-status", token)
        return True
    except Exception as error:
        log(f"проба владельца не прошла: {str(error)[:200]}")
        return False


def prune_backups(keep=4):
    """Убрать старые копии БД, оставив последние `keep` выкладок.

    Склад копий рос без удержания: 179 файлов pre-deploy-*.db на 22 ГБ
    (28.10.2026) — по 10–26 копий на выкладку, потому что выкладок в дне
    несколько. Диск .110 заполнялся на ~2 ГБ в сутки.

    Что удаляем: ТОЛЬКО `pre-deploy-*.db` — их снимает этот же скрипт перед
    каждой выкладкой, и они взаимозаменяемы (свежая копия той же базы).
    Ручные копии (`rescue-*`, `mak112-*`, `durable-review-*` и прочие) не
    трогаем: они сделаны под конкретный разбор и могут быть единственными.
    Ночной слепок на NAS (systemd taskflow-backup.timer) — отдельная
    история, там копии по датам и они на месте.

    Ошибка удаления — только в журнал: уборка не должна ломать выкладку.
    """
    backups = BACKUP_DIR
    if not os.path.isdir(backups):
        return
    try:
        # Строгий шаблон: `pre-deploy-ГГГГММДД-ЧЧММ.db`. Ручные копии,
        # названные похоже (например pre-deploy-manual-20261026-1952.db),
        # под шаблон не подходят и остаются нетронутыми.
        pattern = re.compile(r"^pre-deploy-\d{8}-\d{4}\.db$")
        names = [n for n in os.listdir(backups) if pattern.match(n)]
        if len(names) <= keep:
            return
        # Сортировка по имени: в имени метка времени (YYYYMMDD-HHMM), и
        # лексикографический порядок совпадает с хронологическим.
        names.sort()
        removed = 0
        freed = 0
        for name in names[:-keep]:
            path = os.path.join(backups, name)
            try:
                size = os.path.getsize(path)
                os.unlink(path)
                removed += 1
                freed += size
            except OSError:
                continue
        if removed:
            log(f"бэкапы убраны: {removed} шт., {freed / 1024 / 1024:.0f} МБ "
                f"(оставлено {keep})")
    except Exception as e:
        log(f"уборка бэкапов не прошла: {e}")


def main():
    os.makedirs(STATE, exist_ok=True)
    # Метка «появился коммит»: её ставит сервер после пуша с мака, её же
    # снимает path-юнит. Снимаем в начале: проход уже начался.
    try:
        os.remove(os.path.join(STATE, "trigger"))
    except FileNotFoundError:
        pass
    state("last_run", datetime.now().isoformat(timespec="seconds"))
    if sh("git", "branch", "--show-current").stdout.strip() != "main":
        log("рабочее дерево не на main — выкладку пропускаю")
        return
    # После введения PR локальные коммиты никогда не публикуются и не выкладываются.
    if not sync_from_github():
        return
    head = sh("git", "rev-parse", "HEAD").stdout.strip()
    deployed = state("deployed")
    if not deployed:
        state("deployed", head)
        log(f"первая отметка выкладки: {head[:8]}")
        return
    if head == deployed:
        return
    if sh("git", "diff", "--quiet", deployed, head, "--", "server/").returncode == 0:
        state("deployed", head)  # серверный код не менялся — перезапуск не нужен
        return
    if tree_dirty("server/"):
        log("в server/ незакоммиченные правки — жду")
        recheck()
        return

    pending_since = state("pending_since")
    if not pending_since.startswith(head):
        state("pending_since", f"{head} {int(time.time())}")
    elif time.time() - int(pending_since.split()[1]) > 86400 and state("stale_alarm") != datetime.now().strftime("%Y-%m-%d"):
        state("stale_alarm", datetime.now().strftime("%Y-%m-%d"))
        notify(f"TaskFlow: серверный код {head[:8]} ждёт выкладки больше суток — роли не затихают.")

    work = busy()
    if any(work.values()):
        log("занято: " + ", ".join(f"{k} {v}" for k, v in work.items() if v) + " — жду")
        recheck()
        return

    if state("failed") == head:
        return  # по этому коммиту уже была тревога; ждём новый коммит
    subject = sh("git", "log", "--format=%s", f"{deployed}..{head}", "--", "server/").stdout.strip().splitlines()
    log(f"выкладываю {deployed[:8]} → {head[:8]}: {len(subject)} коммит(ов)")

    try:
        backup = os.path.join(ensure_backup_dir(), f"pre-deploy-{datetime.now():%Y%m%d-%H%M}.db")
    except (OSError, ValueError) as error:
        log(f"Каталог резервных копий недоступен: {error}")
        return
    if sh("sqlite3", DB, f".backup {backup}", cwd=SERVER).returncode != 0:
        log("резервная копия не снялась — выкладку не начинаю")
        return
    os.chmod(backup, 0o600)
    # tsc живёт в зависимостях сервера: в корне репозитория его нет, и
    # проверка типов падала бы на «файла нет» (найдено 30.11.2026 при
    # включении сторожа). Корень — запасной путь для старой раскладки.
    tsc = os.path.join(SERVER, "node_modules", ".bin", "tsc")
    if not os.path.exists(tsc):
        tsc = os.path.join(REPO, "node_modules", ".bin", "tsc")
    check = sh(tsc, "-p", "tsconfig.json", "--noEmit", cwd=SERVER)
    if check.returncode != 0:
        state("failed", head)
        err = (check.stdout + check.stderr).strip().splitlines()[:5]
        log("ошибка типов, выкладка отменена:\n" + "\n".join(err))
        notify(f"TaskFlow: выкладка {head[:8]} отменена — ошибка сборки. Сервер работает на старом коде.\n" + "\n".join(err))
        return
    # Сборка — только штатная (`npm run build` → scripts/committed-build.mjs):
    # она собирает из коммита и пишет отпечаток `dist/.taskflow-build.json`.
    # Прямой tsc его не пишет, и `production-start.mjs` отказывается поднимать
    # такую сборку — выкладка уронила бы сервер (найдено 30.11.2026).
    build = sh("npm", "run", "build", cwd=SERVER, timeout=180)
    if build.returncode != 0:
        state("failed", head)
        notify(f"TaskFlow: сборка dist {head[:8]} упала — проверь сервер.")
        return
    # VACUUM: уборка освободившихся страниц. Нужен потому, что удалённые
    # строки (task_events с манифестами инструкций — 48 МБ) оставляют
    # после себя пустые страницы, и файл БД не сжимается (190 МБ вместо
    # 145). Сжатие требует эксклюзивной блокировки, поэтому делаем его
    # ЗДЕСЬ: выкладка идёт в окно простоя, сервер ещё не перезапущен,
    # а резервная копия уже снята (строкой выше).
    #
    # Ошибка VACUUM не должна отменять выкладку — это обслуживание, а не
    # условие её корректности. Пишем в журнал и идём дальше.
    vacuum = sh("sqlite3", DB, "VACUUM;", cwd=SERVER, timeout=60)
    if vacuum.returncode != 0:
        log(f"VACUUM не прошёл: {(vacuum.stderr or vacuum.stdout).strip()[:200]}")
    else:
        size_mb = os.path.getsize(DB) / 1024 / 1024 if os.path.exists(DB) else 0
        log(f"VACUUM выполнен, размер БД: {size_mb:.0f} МБ")
    # Усечение WAL сразу после VACUUM. VACUUM переписывает всю базу в
    # WAL, и без TRUNCATE этот файл остаётся размером с базу (28.10.2026:
    # после выкладки WAL раздувался до 175 МБ при 174 МБ базы, из них
    # живых страниц — единицы). TRUNCATE переносит кадры в базу и обрезает
    # файл до нуля. Тот же приём, что и в db.ts (journal_size_limit), —
    # только здесь усечение происходит в момент появления раздутия.
    # Ошибка — только в журнал: обслуживание не отменяет выкладку.
    truncate = sh("sqlite3", DB, "pragma wal_checkpoint(TRUNCATE);", cwd=SERVER, timeout=60)
    if truncate.returncode != 0:
        log(f"WAL не усечён: {(truncate.stderr or truncate.stdout).strip()[:200]}")
    else:
        wal = os.path.join(SERVER, "taskflow.db-wal")
        wal_mb = os.path.getsize(wal) / 1024 / 1024 if os.path.exists(wal) else 0
        log(f"WAL усечён, размер: {wal_mb:.1f} МБ")
    # Таймаут выхода: сервер по SIGTERM сначала ждёт конца хода роли
    # (TASKFLOW_DRAIN_SEC, 600 с) — 120 с не хватало, systemctl успевал
    # сдаться, хотя сервер ещё доигрывал ход.
    sh("systemctl", "--user", "restart", "taskflow-server", timeout=180)
    if healthy() and owner_api_healthy():
        state("deployed", head)
        state("pending_since", "")
        log(f"выложено {head[:8]}")
        # Пуш во время выкладки сторож мог не заметить: он был занят.
        if sh("git", "rev-parse", "github/main").stdout.strip() != head:
            recheck()
        # Уборка склада копий — только после успешной выкладки: до неё
        # свежая копия нужна для отката.
        prune_backups()
        notify(f"TaskFlow: выложено {head[:8]} ({len(subject)} серверн. коммит(ов)), сервер отвечает.\n" + "\n".join("• " + s for s in subject[:6]))
    else:
        state("failed", head)
        log("после перезапуска health или owner-session probe не отвечает")
        msg = f"⚠️ TaskFlow: после выкладки {head[:8]} health или owner-session API не прошли. Резервная копия базы: {backup}"
        notify(msg)
        telegram(msg)


if __name__ == "__main__":
    import sys

    # `--busy` — проверка «можно ли перезапускать». Ей же пользуется
    # scripts/restart-server.sh: ручной перезапуск идёт только в простое.
    # Код 0 — простой, 2 — роли работают, 1 — проверить не удалось.
    if "--busy" in sys.argv:
        try:
            work = busy()
        except Exception as e:
            print(f"не удалось проверить занятость: {e}")
            sys.exit(1)
        busy_now = {k: v for k, v in work.items() if v}
        print(json.dumps(busy_now, ensure_ascii=False))
        sys.exit(2 if busy_now else 0)

    try:
        main()
    except Exception as e:
        log(f"сбой сторожа: {e}")
        notify(f"TaskFlow: сторож выкладки упал: {e}")
        raise
