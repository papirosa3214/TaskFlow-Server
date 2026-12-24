/** One composed demo in the official dashboard library. All values are illustrative. */
export const openUIDashboardDemoProgram = [
  '$period = "week"',
  'root = Dashboard([body])',
  'body = Section("Обзор продаж", [controls, numbers, details], "Демонстрационные данные · фильтр обновляет весь обзор")',
  'controls = Row([PeriodPicker($period, [{value:"week",label:"7 дней"},{value:"month",label:"30 дней"}])])',
  'numbers = Kpis([Kpi("Выручка, ₽", $period == "week" ? 640000 : 2380000, "number", $period == "week" ? 590000 : 2120000), Kpi("Заказы", $period == "week" ? 128 : 476, "number", $period == "week" ? 118 : 424), Kpi("Средний чек, ₽", 5000, "number", 5000)])',
  'details = Row([trend, mix])',
  'trend = Card("Динамика выручки", [TimeSeries($period == "week" ? ["Пн","Вт","Ср","Чт","Пт","Сб","Вс"] : ["Нед. 1","Нед. 2","Нед. 3","Нед. 4"], [Series("Выручка", $period == "week" ? [76000,82000,93000,87000,112000,106000,84000] : [510000,580000,650000,640000])])], null, "Рубли · по выбранному периоду")',
  'mix = Card("Каналы продаж", [Donut(["Онлайн","Офлайн"], $period == "week" ? [410000,230000] : [1460000,920000])], null, "Доля выручки по каналу")',
].join("\n");

export const openUICalculatorDemoProgram = [
  '$tier = "team"',
  '$seats = 5',
  'root = Col([Card([headline, choices, count, summary], "soft", 12, 16)])',
  'headline = Col([Badge("ИНТЕРАКТИВНО", "info"), Text("Калькулятор тарифа", "lg", null, "semibold"), Text("Измени тариф или число мест. Ничего не покупаем — это демонстрация.", "sm")], 4)',
  'choices = SegmentedControl($tier, [{value:"team",label:"Команда"},{value:"studio",label:"Студия"}], true)',
  'count = Slider($seats, 1, 25, 1, "Места")',
  'summary = Col([Text("В месяц", "sm"), Text(@Join([$seats * ($tier == "team" ? 600 : 1100), "₽"], " "), "lg", null, "semibold", false, false, true), Text($tier == "team" ? "600 ₽ за место" : "1 100 ₽ за место", "sm")], 3)',
].join("\n");

export const openUIDashboardDemoMessage = [
  "Демо OpenUI · Sales Dashboard. Переключи период, чтобы обновить показатели, график и разбивку по каналам. Данные демонстрационные.",
  "",
  "```openui",
  "// @library dashboard",
  openUIDashboardDemoProgram,
  "```",
  "",
  "Демо OpenUI · Калькулятор тарифа. Два контрола меняют один итог прямо в карточке.",
  "",
  "```openui",
  "// @library intelligent",
  openUICalculatorDemoProgram,
  "```",
].join("\n");
