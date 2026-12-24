# Коллекция форматов и компонентов

## Markdown

Заголовки `##`, короткие абзацы, списки, таблицы GFM на 2–3 столбца, цитаты, код в ```lang, ссылки. Сложные визуалы — не текстом, а `widget` или `html`.


## TaskFlow widgets (```widget)

JSON-объект с полем `type` (обязательно). Поля — только перечисленные; лишние поля
сервер отклоняет. Один блок — один объект.

- `table` — `columns: string[]`, `rows: string[][]`, `title?`.
- `metrics` — `items: {label, value, delta?, trend?}[]`, `title?`; `trend`: up|down|flat.
- `progress` — `items: {label, value, note?}[]`, `title?` (value — число/процент).
- `checklist` — `items: {text, done?, key?}[]`, `title?`.
- `card` — `title?`, `subtitle?`, `body?`, `rows?: {label, value}[]`, `link?`.
- `image` — `url` (https), `title?`, `caption?`, `alt?`, `aspect?`.
- `chart` — `points: {x, y}[]`, `title?`, `kind?: bar|line`, `unit?`.
- `weather` — только из `taskflow_weather`: `location`, `temperature`, `condition`,
  `icon`, `feels_like?`, `humidity?`, `wind?`, `is_day?`, `high?`, `low?`,
  `forecast?: {day, icon, high, low}[]`, `updated_at?`.
- `status_board` — `groups: {label, value, tone, share?, icon?}[]`, `title?`, `note?`.
  `tone`: over|block|inprog|review|done|free|noasg|future.
- `bars_list` — `items: {label, value, max, tone, meta?}[]`, `title?`, `unit?`, `note?`.
- `chain` — `links: {label, state, meta?}[]`, `title?`, `summary?`.
  `state`: done|inprog|over|future|block|review|free.
- `ladder` — `steps: {label, value, state, note?}[]`, `title?`, `overall?`.
- `timeline` — `items: {date, label, state, meta?}[]`, `title?`, `now?`, `past?`.
- `calendar_grid` — `month`, `cells: {date, count, tone?}[]`, `title?`,
  `first_weekday?`, `today?`.
- `heatmap` — `weeks`, `cells: {date, value}[]`, `max`, `title?`, `first_weekday?`, `unit?`.
- `compare` — `left`, `right` (объекты `{label, value, link?}`), `title?`, `subject?`,
  `unit?`, `verdict?`.
- `map` — `points: {lat, lon, name?, kind?, distance_m?}[]`, `title?`, `center?`, `zoom?`,
  `attribution?`.
- `route` — `from`, `to`, `mode`, `points: {lat, lon}[]`, `title?`, `distance_km?`,
  `duration_min?`, `attribution?`.
- `panel` — `children: widget[]`, `title?`, `subtitle?` (вложенные виджеты).
- `form` — `fields: {name, label, kind, options?, placeholder?, value?}[]`, `title?`,
  `submit_label?`, `note?`; `kind`: text|number|select (у select — `options`).
- `buttons` — `buttons: {label, value?, tone?}[]`, `title?`, `note?`.
- `tabs` — `tabs: {label, children: widget[]}[]`, `title?`.
- Служебные `action_form`, `secret_form`, `openui` — не сочиняй, только готовые данные инструментов.

## OpenUI Swift (```openui-swift)

Корень `Col([...])`; `Card` не использовать; только перечисленные компоненты; `$переменная` для ввода, `@ToAssistant(...)` для кнопки. Полные правила — `../openui/PROMPT.md`.

# Компоненты OpenUI (сигнатуры)

Col(children: Node[], gap?: number, align?: "start" | "center" | "end" | "stretch")
Row(children: Node[], gap?: number, align?: "start" | "center" | "end" | "stretch", justify?: "start" | "center" | "end" | "between", wrap?: boolean)
Box(children?: Node[], direction?: "row" | "col", gap?: number, padding?: number, background?: Color, radius?: Radius, border?: boolean, width?: Length, height?: Length, flex?: number, align?: "start" | "center" | "end" | "stretch", justify?: "start" | "center" | "end" | "between", wrap?: boolean)
Grid(children: Node[], columns?: number, minChildWidth?: number, gap?: number)
Carousel(children: Node[], itemWidth?: number, gap?: number)
Popover(trigger: string | Node[], content: string | Node[])
Divider()
Spacer()
Title(text: string, size?: "sm" | "md" | "lg" | "xl" | "2xl" | "3xl", color?: Color)
Text(text: string | Node[], size?: "xs" | "sm" | "md" | "lg", color?: Color, weight?: "normal" | "medium" | "semibold", italic?: boolean, lineThrough?: boolean, tabularNums?: boolean, maxLines?: number)
Caption(text: string, color?: Color)
Label(text: string)
Badge(text: string, color?: "neutral" | "info" | "success" | "warning" | "danger" | "purple" | "pink", icon?: string)
Link(text: string, url: string)
List(items: (string | ListItem)[], marker?: "bullet" | "number" | "none", timeline?: boolean)
ListItem(title: string, description?: string, marker?: string, children?: Node[])
Markdown(text: string)
Quote(text: string, cite?: string)
Code(code: string, language?: string)
Math(tex: string, inline?: boolean)
Button(label: string, action?: ActionExpression, variant?: "solid" | "outline" | "soft" | "ghost", color?: "primary" | "danger" | "success", size?: "sm" | "md" | "lg", icon?: string, disabled?: boolean, block?: boolean)
IconButton(icon: string, action?: ActionExpression, label?: string, variant?: "outline" | "ghost" | "solid")
Pressable(children: Node[], action?: ActionExpression, selected?: boolean, padding?: number, background?: Color, radius?: Radius)
Input(value: $binding<string | number>, label?: string, type?: "text" | "number", placeholder?: string, rules?: Rules)
TextArea(value: $binding<string>, label?: string, placeholder?: string, rows?: number, rules?: Rules)
Select(value: $binding<string>, options: (string | {value: string, label: string})[], label?: string, placeholder?: string, rules?: Rules)
SegmentedControl(value: $binding<string>, options: (string | {value: string, label: string})[], block?: boolean)
Slider(value: $binding<number>, min: number, max: number, step?: number, label?: string, unit?: string, marks?: {value: number, label: string}[])
Checkbox(checked: $binding<boolean>, label: string, lineThrough?: boolean, rules?: Rules)
RadioGroup(value: $binding<string>, options: (string | {value: string, label: string, description?: string})[], label?: string, variant?: "list" | "pills" | "cards", rules?: Rules)
DatePicker(value: $binding<string>, label?: string, min?: string, max?: string, rules?: Rules)
Timer(seconds: $binding<number>, label?: string)
Form(children: Node[])
Image(src: string, alt: string, aspectRatio?: number, radius?: Radius, fit?: "cover" | "contain")
Icon(name: string, size?: "sm" | "md" | "lg" | "xl", color?: Color)
Table(columns: string[], rows: any[][])
Chart(type: "bar" | "line" | "area" | "pie" | "donut" | "scatter", data: Record<string, string | number>[], x?: string, series?: string[], format?: "number" | "percent", stacked?: boolean, height?: number)
Flashcard(front: string | Node[], back: string | Node[], hint?: string)
Celebration(when: boolean)
Svg(children: (Circle | Ellipse | Rect | Line | Path | Polyline | Polygon | SvgText | G)[], viewBox: string, label?: string, width?: Length, height?: Length)
Circle(cx: number, cy: number, r: number, fill?: Color, stroke?: Color, strokeWidth?: number, opacity?: number)
Ellipse(cx: number, cy: number, rx: number, ry: number, fill?: Color, stroke?: Color, strokeWidth?: number, opacity?: number)
Rect(x: number, y: number, width: number, height: number, fill?: Color, stroke?: Color, strokeWidth?: number, opacity?: number, rx?: number)
Line(x1: number, y1: number, x2: number, y2: number, stroke?: Color, strokeWidth?: number, opacity?: number)
Path(d: string, fill?: Color, stroke?: Color, strokeWidth?: number, opacity?: number)
Polyline(points: string, fill?: Color, stroke?: Color, strokeWidth?: number, opacity?: number)
Polygon(points: string, fill?: Color, stroke?: Color, strokeWidth?: number, opacity?: number)
SvgText(text: string, x: number, y: number, size?: number, fill?: Color, anchor?: "start" | "middle" | "end", weight?: "normal" | "medium" | "semibold")
G(children: (Circle | Ellipse | Rect | Line | Path | Polyline | Polygon | SvgText)[], transform?: string, opacity?: number)


## HTML/CSS/JS (```html)

- Допустимо: HTML5, CSS (переменные, grid/flex, `@keyframes`, transitions), инлайн SVG
  с SMIL/CSS, Canvas 2D, Web Animations API, обычный JS для локального интерактива,
  библиотеки с `cdn.jsdelivr.net` / `cdnjs.cloudflare.com`.
- Нельзя: API-запросы (`fetch`/XHR/WebSocket), `localStorage`/cookie, секреты,
  навигация внутри WebView (ссылки открываются в Safari), внешние шрифты и случайные
  картинки (рисуй SVG/CSS/Canvas).
- Лимит ~40 КБ, телефон от 320 px, темы light/dark, тач-цели ≥44 px,
  `prefers-reduced-motion`, высота по контенту (без 100vh).
- `<!--tf-flat-->` в начале — убрать рамку/заголовок карточки.
- `TaskFlow.runCommand` — только при необходимости реального действия (подтверждает владелец).
