// Ключ машины (мака) для шлюза — одной командой с сервера.
//
// Запуск из server/:  npx tsx scripts/issue-machine-key.ts [имя] [--roots путь,путь] [--id id]
//
// Зачем: ключ машины выдаётся только владельцу по HTTP (POST /api/machines), а
// когда хост уже стоит и стучится «unauthorized» (в реестре записи нет),
// заходить владельцу в приложение ради этого неудобно. Эта команда работает с
// базой напрямую, под пользователем сервера: нужен физический доступ к .110, в
// сети она ничего не открывает.
//
// Ключ печатается ОДИН раз — в базе остаётся только его sha256. Дальше его
// надо положить в Keychain мака: host/scripts/install-keychain.sh.
import db from "../src/db.js";
import { issueMachineKey, listMachines } from "../src/host/machines.js";

/** Id машины мака зашит в server/scripts/task-context-hosts.json — проекты
 *  ролей находят репозиторий по нему. Случайный id оставил бы их без пути. */
const MAC_MACHINE_ID = process.env.TASKFLOW_MAC_MACHINE_ID || null;
const MAC_ROOTS = (process.env.TASKFLOW_HOST_ROOTS || "").split(",").filter(Boolean);

const argv = process.argv.slice(2);
const значениеФлага = (имя: string): string | null => {
  const индекс = argv.indexOf(имя);
  return индекс >= 0 ? argv[индекс + 1] ?? null : null;
};

// Имя — первый аргумент, который не флаг и не значение флага.
const значенияФлагов = new Set(
  ["--roots", "--id"]
    .map((флаг) => значениеФлага(флаг))
    .filter((v): v is string => typeof v === "string"),
);
const имя =
  argv.find((a) => !a.startsWith("--") && !значенияФлагов.has(a)) ?? "mac";
const корни = (значениеФлага("--roots") ?? (имя === "mac" ? MAC_ROOTS.join(",") : ""))
  .split(",")
  .map((r) => r.trim())
  .filter(Boolean);
const id = значениеФлага("--id") ?? (имя === "mac" ? MAC_MACHINE_ID : null);

if (!корни.length) {
  console.error("Нужен хотя бы один разрешённый корень: --roots /Users/taskflow/Projects/…");
  process.exit(1);
}

// Машину с этим именем заводим заново: прежняя запись отозвана или её нет
// вовсе — «уже есть и не отозвана» означает, что ключ уже выдан и живёт.
const прежние = db
  .prepare("SELECT id, name, token_prefix FROM machines WHERE name = ? AND revoked_at IS NULL")
  .all(имя) as Array<{ id: string; name: string; token_prefix: string }>;
if (прежние.length) {
  console.error(
    `Машина «${имя}» уже заведена и не отозвана (${прежние.map((m) => m.id).join(", ")}). ` +
      "Ключ от неё заново не выдаётся: сначала отзови машину (приложение → Настройки → Машины, или DELETE /api/machines/:id).",
  );
  process.exit(1);
}

const { machine, token } = issueMachineKey({
  name: имя,
  allowedRoots: корни,
  platform: "darwin",
  id,
});

console.log("");
console.log(`Машина: ${machine.name} (${machine.id})`);
console.log(`Корни:  ${machine.allowed_roots.join(", ")}`);
console.log(`Ключ:   ${token}`);
console.log("");
console.log("Дальше на маке (ключ печатается один раз — скопируй сейчас):");
console.log(`  ssh mac 'security add-generic-password -U -a mac -s taskflow-host -D user \\`);
console.log(`    -j "taskflow-host: ключ машины для шлюза TaskFlow" -w "${token}"'`);
console.log("  ssh mac 'launchctl kickstart -k gui/$(id -u)/com.taskflow.host'");
console.log("");
console.log(`Реестр машин: ${listMachines().map((m) => `${m.name}(${m.id}${m.revoked_at ? ", отозвана" : ""})`).join(", ")}`);
console.log("");
