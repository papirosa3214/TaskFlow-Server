# Метрики и график в панели (widget)

Запрос: «Покажи итоги недели: всего 12, готово 8, по дням 3, 5, 4».

```widget
{"type":"panel","title":"Итоги недели","children":[{"type":"metrics","items":[{"label":"Всего","value":"12","delta":"+3","trend":"up"},{"label":"Готово","value":"8"}]},{"type":"chart","title":"По дням","kind":"bar","points":[{"x":"Пн","y":3},{"x":"Вт","y":5},{"x":"Ср","y":4}]}]}
```
