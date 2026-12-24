# Показатели и график

```openui-swift
root = Col([
  Title("Динамика"),
  Row([
    Box([Caption("Всего"), Title("12")], padding: 12),
    Box([Caption("Готово"), Title("8")], padding: 12)
  ], gap: 12),
  Chart(type: "bar", data: [{"day": "Пн", "value": 3}, {"day": "Вт", "value": 5}], x: "day", series: ["value"])
])
```
