// Реальные данные OpenF1 для нативных F1-графиков OpenUI.
//
// В демо thesysdev/openui-f1-dashboard каждый график сам зовёт инструмент
// (`/api/f1/get_results` и т. п.) и рисует строки. У нас Query/Mutation не
// подключены, поэтому строки подставляет сервер в момент выдачи виджета:
// `hydrateF1Charts` обходит готовое дерево и заполняет `chart_points` для
// HeadToHeadBars и RankedBars. Форма строк повторяет `sessionMeasures`,
// `MEASURES` и `getResults` оригинала (src/components/f1-charts-genui.tsx,
// src/lib/f1/tools/results.ts). Ни одна цифра не считается нами «на глаз»:
// всё приходит из api.openf1.org.
import type {NativeNode, NativeWidget} from './openUINative.js';
import {prepareNativeDisplay} from './openUIDisplay.js';

const BASE = 'https://api.openf1.org/v1';
const CURRENT_YEAR = 2026;
const REQUEST_TIMEOUT_MS = 8000;
/** Завершённые сессии не меняются: держим ответы до перезапуска сервера. */
const cache = new Map<string, {at: number; data: any[]}>();
const sessionRefs = new Map<string, {at: number; session: Session}>();
const SESSION_TTL_MS = 10 * 60_000;

type Session = {
  key: number;
  name: string;
  type: string;
  year: number;
  dateStart: string;
  dateEnd: string;
  meetingName: string;
  circuit: string;
  location: string;
  country: string;
  cancelled?: boolean;
};

const fold = (x: unknown) =>
  String(x ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

async function api(path: string): Promise<any[]> {
  const hit = cache.get(path);
  if (hit) return hit.data;
  // Бесплатный OpenF1: не больше 3 запросов в секунду. Очередь с паузой
  // повторяет ограничитель оригинала (src/lib/f1/openf1.ts).
  const data = await enqueue(async () => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${BASE}/${path}`, {signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)});
      if (res.status === 429 && attempt < 3) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw Error(`OpenF1 ${res.status} ${path.split('?')[0]}`);
      const body = (await res.json()) as any[];
      if (!Array.isArray(body)) throw Error('OpenF1: ожидался список');
      return body;
    }
  });
  cache.set(path, {at: Date.now(), data});
  return data;
}

let queue: Promise<unknown> = Promise.resolve();
let lastCall = 0;
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const wait = lastCall + 350 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    return job();
  });
  queue = run.catch(() => {});
  return run;
}

async function allSessions(year: number): Promise<Session[]> {
  const raw = await api(`sessions?year=${year}`);
  return raw
    .filter((s) => !s.is_cancelled)
    .map((s) => ({
      key: Number(s.session_key),
      name: String(s.session_name ?? ''),
      type: String(s.session_type ?? ''),
      year: Number(s.year ?? year),
      dateStart: String(s.date_start ?? ''),
      dateEnd: String(s.date_end ?? ''),
      meetingName: String(s.meeting_name ?? s.location ?? ''),
      circuit: String(s.circuit_short_name ?? ''),
      location: String(s.location ?? ''),
      country: String(s.country_name ?? ''),
    }))
    .sort((a, b) => a.dateStart.localeCompare(b.dateStart));
}

const TYPE_WORDS: Array<[RegExp, string]> = [
  [/\b(sprint qualifying|sprint quali|sq)\b/, 'Sprint Qualifying'],
  [/\b(qualifying|quali|q)\b/, 'Qualifying'],
  [/\b(race|gp|grand prix)\b/, 'Race'],
  [/\b(sprint|spr)\b/, 'Sprint'],
  [/\b(fp1|practice 1|p1)\b/, 'Practice 1'],
  [/\b(fp2|practice 2|p2)\b/, 'Practice 2'],
  [/\b(fp3|practice 3|p3)\b/, 'Practice 3'],
];

const finished = (s: Session) => Date.parse(s.dateEnd) < Date.now();
const label = (s: Session) => `${s.year} ${s.meetingName} · ${s.name}`;

/**
 * Разбор аргумента `session` в духе оригинала (src/lib/f1/resolve.ts):
 * «latest», «Baku qualifying», «2025 Spa», «round 5». Возвращает только
 * завершённую сессию: график не рисует будущую гонку.
 */
export async function resolveSession(ref: string, signal?: AbortSignal): Promise<Session> {
  const raw = String(ref ?? 'latest').trim() || 'latest';
  const cached = sessionRefs.get(raw);
  if (cached && Date.now() - cached.at < SESSION_TTL_MS) return cached.session;
  let text = ` ${fold(raw).replace(/[-_/,]+/g, ' ')} `;
  const yearMatch = /\b(20[12]\d)\b/.exec(text);
  const year = yearMatch ? Number(yearMatch[1]) : CURRENT_YEAR;
  if (yearMatch) text = text.replace(yearMatch[0], ' ');
  let type = 'Race';
  for (const [re, name] of TYPE_WORDS) {
    if (re.test(text)) {
      type = name;
      text = text.replace(re, ' ');
      break;
    }
  }
  const sessions = (await allSessions(year)).filter((s) => s.name === type && finished(s));
  if (!sessions.length) throw Error(`Нет завершённой сессии ${type} в ${year}`);
  const latest = /(latest|last|previous|most recent|recent|current|this)/.test(text);
  const rest = text.replace(
    /\b(latest|last|previous|most recent|recent|current|this|next|upcoming|coming|weekend|session|the|of|in|at|round)\b/g,
    ' ',
  );
  const words = rest.split(/\s+/).filter(Boolean);
  const phrase = fold(words.join(' '));
  const has = (hay: string, word: string) =>
    new RegExp(`(^|[^a-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(fold(hay));
  const score = (s: Session) => {
    const tiers: Array<[number, string]> = [
      [12, `${s.meetingName} ${s.name} grand prix`],
      [10, [s.location, s.circuit, s.country].join(' | ')],
      [6, s.country],
    ];
    for (const [points, hay] of tiers) if (phrase && has(hay, phrase)) return points;
    return words.filter((w) => w.length > 2 && has(tiers.map(([, x]) => x).join(' | '), w)).length;
  };
  const picked = words.length
    ? sessions
        .map((session) => ({session, n: score(session)}))
        .filter((x) => x.n > 0)
        .sort((a, b) => b.n - a.n || b.session.dateStart.localeCompare(a.session.dateStart))[0]?.session
    : undefined;
  const session = latest || !picked ? sessions[sessions.length - 1] : picked;
  sessionRefs.set(raw, {at: Date.now(), session});
  if (signal?.aborted) throw Error('OpenF1: отменено');
  return session;
}

async function sessionDrivers(key: number): Promise<Map<number, {code: string; team: string; colour: string}>> {
  const rows = await api(`drivers?session_key=${key}`);
  const map = new Map<number, {code: string; team: string; colour: string}>();
  for (const d of rows)
    map.set(Number(d.driver_number), {
      code: String(d.name_acronym ?? ''),
      team: String(d.team_name ?? ''),
      colour: String(d.team_colour ?? ''),
    });
  return map;
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/** Строки `get_results` оригинала: код, позиция, круг/квал-времена. */
type ResultRow = {
  code: string;
  position: number | null;
  grid: number | null;
  gained: number | null;
  points: number | null;
  fastestLapSeconds: number | null;
  bestSeconds: number | null;
  gapToPole: number | null;
  q1: string | null;
  q2: string | null;
  q3: string | null;
  laps: number | null;
  team: string;
  colour: string;
};

/** Повторяет построение строк в src/lib/f1/tools/results.ts (qualifying-ветка). */
async function qualifyingRows(session: Session): Promise<ResultRow[]> {
  const [results, drivers] = await Promise.all([api(`session_result?session_key=${session.key}`), sessionDrivers(session.key)]);
  return results
    .slice()
    .sort((a, b) => Number(a.position ?? 99) - Number(b.position ?? 99))
    .map((r) => {
      const times: Array<number | null> = Array.isArray(r.duration) ? r.duration : [r.duration];
      const gaps: Array<number | null> = Array.isArray(r.gap_to_leader) ? r.gap_to_leader : [r.gap_to_leader];
      let last: [number, number] | null = null;
      times.forEach((t, i) => {
        if (isNum(t)) last = [t, Number(gaps[i] ?? 0)];
      });
      const meta = drivers.get(Number(r.driver_number));
      const lap = (seconds: unknown) => (isNum(seconds) ? `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(3).padStart(6, '0')}` : null);
      return {
        code: meta?.code ?? String(r.driver_number),
        position: isNum(r.position) ? r.position : null,
        grid: null,
        gained: null,
        points: null,
        fastestLapSeconds: null,
        bestSeconds: last ? (last as [number, number])[0] : null,
        gapToPole: last ? round3((last as [number, number])[1]) : null,
        q1: lap(times[0]),
        q2: lap(times[1]),
        q3: lap(times[2]),
        laps: isNum(r.number_of_laps) ? r.number_of_laps : null,
        team: meta?.team ?? '',
        colour: meta?.colour ?? '',
      };
    });
}

type Measure = {label: string; values: [number, number]; better: 'higher' | 'lower'; format?: string};

/**
 * HeadToHeadBars: две меры для двух гонщиков. Для квалификации меры — позиция,
 * лучшее время, отставание от поула и круги; для гонки — как в оригинале
 * (`sessionMeasures`): финиш, старт, отыгранные места, быстрый круг, очки.
 */
async function headToHeadMeasures(session: Session, pair: [string, string]): Promise<Measure[]> {
  const want = pair.map((c) => fold(c));
  const rows = await qualifyingRows(session);
  const find = (code: string) => rows.find((r) => fold(r.code) === fold(code));
  const a = find(pair[0] ?? '');
  const b = find(pair[1] ?? '');
  if (!a || !b) throw Error(`Нет данных OpenF1 для ${want.join(' / ')} в ${label(session)}`);
  const measures: Measure[] = [];
  const two = (key: keyof ResultRow): any[] => [a[key], b[key]];
  const add = (name: string, key: keyof ResultRow, better: 'higher' | 'lower', format?: string) => {
    const [x, y] = two(key);
    if (isNum(x) && isNum(y)) measures.push({label: name, values: [x, y], better, format});
  };
  if (session.name === 'Qualifying' || session.name === 'Sprint Qualifying') {
    add('Position', 'position', 'lower');
    add('Best lap (s)', 'bestSeconds', 'lower');
    add('Gap to pole (s)', 'gapToPole', 'lower');
    add('Laps', 'laps', 'higher');
  } else {
    add('Finish', 'position', 'lower');
    add('Grid', 'grid', 'lower');
    add('Places gained', 'gained', 'higher');
    add('Fastest lap (s)', 'fastestLapSeconds', 'lower');
    add('Points', 'points', 'higher');
  }
  return measures;
}

/** MEASURES из src/components/f1-charts-genui.tsx: мера → ключ строки. */
const RANKED_MEASURES: Record<string, {key: keyof ResultRow; order: 'asc' | 'desc'}> = {
  'gap to pole': {key: 'gapToPole', order: 'asc'},
  'best lap': {key: 'bestSeconds', order: 'asc'},
  'fastest lap': {key: 'fastestLapSeconds', order: 'asc'},
  'positions gained': {key: 'gained', order: 'desc'},
  'race points': {key: 'points', order: 'desc'},
};

async function rankedRows(session: Session, measure: string, top: number): Promise<Array<{label: string; code: string; value: number; display: string}>> {
  const spec = RANKED_MEASURES[fold(measure).trim()];
  if (!spec) throw Error(`Неизвестная мера RankedBars: ${measure}`);
  const rows = (await qualifyingRows(session)).filter((r) => isNum(r[spec.key]));
  const sorted = rows.sort((x, y) =>
    spec.order === 'asc' ? Number(x[spec.key]) - Number(y[spec.key]) : Number(y[spec.key]) - Number(x[spec.key]),
  );
  return sorted.slice(0, Math.max(1, Math.min(top || 10, 22))).map((r) => {
    const value = Number(r[spec.key]);
    const display =
      spec.key === 'gapToPole' ? `+${value.toFixed(3)}s` : spec.key === 'bestSeconds' ? `${value.toFixed(3)}s` : String(value);
    return {label: r.code, code: r.code, value, display};
  });
}


/** Круги сессии одним списком (OpenF1 `laps`). */
async function sessionLaps(key: number): Promise<any[]> {
  return api(`laps?session_key=${key}`);
}

/** Код гонщика по номеру для сессии. */
async function codeMap(key: number): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  for (const [n, d] of await sessionDrivers(key)) map.set(n, d.code);
  return map;
}

/** Строки get_lap_times в форме оригинала: {lap, CODE: seconds, CODE_note}. */
async function lapTimeRows(session: Session, drivers: string[]): Promise<Array<Record<string, any>>> {
  const [laps, codes] = await Promise.all([sessionLaps(session.key), codeMap(session.key)]);
  const wanted = drivers.map((c) => fold(c));
  const byNumber = new Map<number, string>();
  for (const [n, code] of codes) if (wanted.includes(fold(code))) byNumber.set(n, code);
  const byLap = new Map<number, Record<string, any>>();
  for (const lap of laps) {
    const code = byNumber.get(Number(lap.driver_number));
    if (!code) continue;
    const row = byLap.get(Number(lap.lap_number)) ?? {lap: Number(lap.lap_number)};
    row[code] = isNum(lap.lap_duration) ? lap.lap_duration : null;
    if (lap.is_pit_out_lap) row[`${code}_note`] = 'pit out';
    byLap.set(Number(lap.lap_number), row);
  }
  return [...byLap.values()].sort((a, b) => a.lap - b.lap);
}

/** Строки get_gaps: {lap, CODE: gap} — отставание по кругам (интервалы OpenF1). */
async function gapRows(session: Session, drivers: string[], reference?: string): Promise<Array<Record<string, any>>> {
  const [laps, intervals, codes] = await Promise.all([
    sessionLaps(session.key),
    api(`intervals?session_key=${session.key}`),
    codeMap(session.key),
  ]);
  const lapEnd = new Map<string, number>();
  for (const lap of laps) {
    const t = Date.parse(String(lap.date_start ?? '')) + Number(lap.lap_duration ?? 0) * 1000;
    if (isNum(lap.lap_duration) && Number.isFinite(t)) lapEnd.set(`${lap.driver_number}:${lap.lap_number}`, t);
  }
  const byDriver = new Map<number, Array<{t: number; gap: number | null}>>();
  for (const i of intervals) {
    const t = Date.parse(String(i.date ?? ''));
    const gap = isNum(i.gap_to_leader) ? i.gap_to_leader : typeof i.gap_to_leader === 'string' ? Infinity : null;
    if (!Number.isFinite(t)) continue;
    const list = byDriver.get(Number(i.driver_number)) ?? [];
    list.push({t, gap});
    byDriver.set(Number(i.driver_number), list);
  }
  for (const list of byDriver.values()) list.sort((a, b) => a.t - b.t);
  const numbers = [...codes.keys()];
  const wanted = drivers.length ? drivers.map((c) => fold(c)) : [];
  const chosen = numbers.filter((n) => (wanted.length ? wanted.includes(fold(codes.get(n) ?? '')) : true));
  const maxLap = Math.max(0, ...laps.map((l) => Number(l.lap_number) || 0));
  const referenceCode = reference && fold(reference) !== 'leader' ? fold(reference) : '';
  const referenceNumber = referenceCode
    ? numbers.find((n) => fold(codes.get(n) ?? '') === referenceCode)
    : undefined;
  const rows: Array<Record<string, any>> = [];
  for (let lap = 1; lap <= maxLap; lap++) {
    const row: Record<string, any> = {lap};
    for (const n of chosen) {
      const code = codes.get(n) ?? String(n);
      const end = lapEnd.get(`${n}:${lap}`);
      if (end === undefined) { row[code] = null; continue; }
      const list = byDriver.get(n);
      if (!list?.length) { row[code] = null; continue; }
      let hit: {t: number; gap: number | null} | undefined;
      for (const sample of list) if (sample.t <= end + 1500) hit = sample;
      let value = hit?.gap ?? null;
      if (value === Infinity) value = null;
      if (referenceNumber !== undefined && n !== referenceNumber) {
        const refEnd = lapEnd.get(`${referenceNumber}:${lap}`);
        if (refEnd === undefined) value = null;
        else {
          const refList = byDriver.get(referenceNumber);
          let refHit: {t: number; gap: number | null} | undefined;
          for (const sample of refList ?? []) if (sample.t <= refEnd + 1500) refHit = sample;
          value = value != null && refHit?.gap != null ? round3(value - refHit.gap) : null;
        }
      } else if (referenceNumber === n) value = 0;
      row[code] = value;
    }
    rows.push(row);
  }
  const hasValue = rows.some((r) => Object.entries(r).some(([k, v]) => k !== 'lap' && isNum(v)));
  if (!hasValue) {
    // Интервалов нет: падение до разницы времён конца круга.
    const leader = new Map<number, number>();
    for (const [key, t] of lapEnd) {
      const [, lap] = key.split(':').map(Number);
      const current = leader.get(lap);
      if (current === undefined || t < current) leader.set(lap, t);
    }
    for (const row of rows) {
      for (const n of chosen) {
        const code = codes.get(n) ?? String(n);
        const t = lapEnd.get(`${n}:${row.lap}`);
        const lead = leader.get(row.lap);
        row[code] = t !== undefined && lead !== undefined ? round3((t - lead) / 1000) : null;
      }
    }
  }
  return rows;
}

/** Строки get_stints: {code, stint, compound, lapStart, lapEnd, laps}. */
async function stintRows(session: Session, drivers: string[], top: number): Promise<Array<Record<string, any>>> {
  const [stints, codes] = await Promise.all([api(`stints?session_key=${session.key}`), codeMap(session.key)]);
  const wanted = drivers.length ? drivers.map((c) => fold(c)) : [];
  let order = wanted.length
    ? [...codes.entries()].filter(([, c]) => wanted.includes(fold(c))).map(([n]) => n)
    : (await qualifyingRows(session))
        .slice(0, Math.max(1, Math.min(top || 10, 22)))
        .map((r) => [...codes.entries()].find(([, c]) => fold(c) === fold(r.code))?.[0])
        .filter((n): n is number => typeof n === 'number');
  const rank = new Map(order.map((n, i) => [n, i]));
  return stints
    .filter((s) => rank.has(Number(s.driver_number)))
    .map((s) => ({
      code: codes.get(Number(s.driver_number)) ?? String(s.driver_number),
      stint: Number(s.stint_number ?? 0),
      compound: s.compound == null ? null : String(s.compound),
      lapStart: isNum(s.lap_start) ? s.lap_start : null,
      lapEnd: isNum(s.lap_end) ? s.lap_end : null,
      laps: isNum(s.lap_start) && isNum(s.lap_end) ? s.lap_end - s.lap_start + 1 : null,
    }))
    .sort((a, b) => {
      const na = [...codes.entries()].find(([, c]) => c === a.code)?.[0] ?? 0;
      const nb = [...codes.entries()].find(([, c]) => c === b.code)?.[0] ?? 0;
      return (rank.get(na) ?? 0) - (rank.get(nb) ?? 0) || a.stint - b.stint;
    });
}

/**
 * Строки прогрессии чемпионата (get_standings view "progression"):
 * {round, circuit, CODE: points} — очки после каждой гонки сезона.
 * Состав и коды гонщиков берём из последней гонки сезона: номера в сезоне
 * стабильны, а запросов тогда в два раза меньше (лимит OpenF1 — 30/мин).
 */
let progressPromise: Promise<Array<{round: number; circuit: string; race: string; points: Map<string, number>}>> | null = null;
function seasonProgress() {
  if (!progressPromise) {
    progressPromise = (async () => {
      const races = (await allSessions(CURRENT_YEAR)).filter((s) => s.name === 'Race' && finished(s));
      const last = races[races.length - 1];
      const codes = last ? await codeMap(last.key) : new Map<number, string>();
      const rows: Array<{round: number; circuit: string; race: string; points: Map<string, number>}> = [];
      for (let i = 0; i < races.length; i++) {
        const race = races[i];
        const standings = await api(`championship_drivers?session_key=${race.key}`);
        const points = new Map<string, number>();
        for (const s of standings) {
          const code = codes.get(Number(s.driver_number));
          if (code && isNum(s.points_current)) points.set(code, s.points_current);
        }
        rows.push({round: i + 1, circuit: race.circuit, race: race.meetingName, points});
      }
      return rows;
    })().catch((e) => {
      progressPromise = null;
      throw e;
    });
  }
  return progressPromise;
}

async function progressRows(codes: string[], top: number): Promise<Array<Record<string, any>>> {
  const season = await seasonProgress();
  const wanted = codes.map((c) => fold(c));
  const first = season[season.length - 1];
  let chosen: string[];
  if (wanted.length) chosen = codes.slice(0, 8);
  else
    chosen = [...(first?.points ?? new Map())]
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.max(1, Math.min(top || 5, 8)))
      .map(([code]) => code);
  return season.map((r) => {
    const row: Record<string, any> = {round: r.round, circuit: r.circuit, race: r.race};
    for (const code of chosen) row[code] = r.points.get(code) ?? 0;
    return row;
  });
}

/** Заполнить `data` узлов F1-графиков реальными строками OpenF1. */
async function hydrateNode(node: NativeNode): Promise<void> {
  const props = node.props as Record<string, any>;
  if (node.name === 'HeadToHeadBars') {
    const drivers = Array.isArray(props.drivers) ? props.drivers.map(String) : [];
    if (drivers.length < 2) throw Error('HeadToHeadBars: нужны два кода гонщиков');
    const session = await resolveSession(String(props.session ?? 'latest'));
    const measures = await headToHeadMeasures(session, [drivers[0], drivers[1]]);
    if (!measures.length) throw Error(`Нет общих мер для ${drivers.join(' / ')} в ${label(session)}`);
    props.data = measures.map((m) => ({label: m.label, values: m.values, better: m.better}));
    props.session_label = label(session);
  } else if (node.name === 'RankedBars') {
    const session = await resolveSession(String(props.session ?? 'latest'));
    const measure = String(props.measure ?? 'gap to pole');
    props.data = await rankedRows(session, measure, Number(props.top ?? 10));
    props.session_label = label(session);
  } else if (node.name === 'LapTimes') {
    const drivers = Array.isArray(props.drivers) ? props.drivers.map(String) : [];
    const session = await resolveSession(String(props.session ?? 'latest'));
    const who = drivers.length ? drivers.slice(0, 2) : (await qualifyingRows(session)).slice(0, 1).map((r) => r.code);
    if (!who.length) throw Error('LapTimes: нет гонщиков для сессии');
    props.data = await lapTimeRows(session, who);
    props.drivers = who;
    props.session_label = label(session);
  } else if (node.name === 'RaceTrace') {
    const drivers = Array.isArray(props.drivers) ? props.drivers.map(String) : [];
    const session = await resolveSession(String(props.session ?? 'latest'));
    const who = drivers.length ? drivers.slice(0, 8) : (await qualifyingRows(session)).slice(0, 6).map((r) => r.code);
    if (!who.length) throw Error('RaceTrace: нет гонщиков для сессии');
    props.data = await lapTimeRows(session, who);
    props.drivers = who;
    props.session_label = label(session);
  } else if (node.name === 'GapChart') {
    const drivers = Array.isArray(props.drivers) ? props.drivers.map(String) : [];
    const session = await resolveSession(String(props.session ?? 'latest'));
    const who = drivers.length ? drivers.slice(0, 6) : (await qualifyingRows(session)).slice(0, 4).map((r) => r.code);
    if (!who.length) throw Error('GapChart: нет гонщиков для сессии');
    props.data = await gapRows(session, who, typeof props.reference === 'string' ? props.reference : undefined);
    props.drivers = who;
    props.session_label = label(session);
  } else if (node.name === 'StintBar') {
    const drivers = Array.isArray(props.drivers) ? props.drivers.map(String) : [];
    const session = await resolveSession(String(props.session ?? 'latest'));
    props.data = await stintRows(session, drivers, Number(props.top ?? 10));
    props.session_label = label(session);
  } else if (node.name === 'ChampionshipProgress') {
    const drivers = Array.isArray(props.drivers) ? props.drivers.map(String) : [];
    props.data = await progressRows(drivers, 5);
  } else if (node.name === 'Sparkline') {
    const driver = String(props.driver ?? '');
    if (!driver) throw Error('Sparkline: нужен код гонщика');
    const rows = await progressRows([driver], 1);
    props.data = rows.map((r) => (isNum(r[driver]) ? r[driver] : 0));
    props.labels = rows.map((r) => String(r.circuit ?? r.round));
  } else return;
  prepareNativeDisplay(node, 'f1');
  delete props.provider_error;
}

/**
 * Обойти дерево и подтянуть данные для F1-графиков, у которых нет `data`.
 * Ошибка источника пишется в `provider_error`, а не ломает виджет.
 */
const F1_DATA_CHARTS = new Set([
  'HeadToHeadBars',
  'RankedBars',
  'LapTimes',
  'RaceTrace',
  'GapChart',
  'StintBar',
  'ChampionshipProgress',
  'Sparkline',
]);

export async function hydrateF1Charts(widget: NativeWidget): Promise<NativeWidget> {
  if (widget.library !== 'f1') return widget;
  const targets: NativeNode[] = [];
  const walk = (node: NativeNode) => {
    if (F1_DATA_CHARTS.has(node.name)) {
      if (!Array.isArray(node.props.data) || !node.props.data.length) targets.push(node);
    }
    for (const slot of Object.values(node.slots)) for (const child of slot) walk(child);
  };
  walk(widget.root);
  if (!targets.length) return widget;
  await Promise.all(
    targets.map(async (node) => {
      try {
        await hydrateNode(node);
      } catch (e) {
        node.props.provider_error = e instanceof Error ? e.message : 'OpenF1 недоступен';
      }
    }),
  );
  return widget;
}

/** Строки get_results в форме инструмента демо: {session, rows}. */
export async function openF1Results(ref: string, top?: number): Promise<{session: string; rows: ResultRow[]}> {
  const session = await resolveSession(ref);
  const rows = await qualifyingRows(session);
  return {session: label(session), rows: typeof top === 'number' ? rows.slice(0, top) : rows};
}
