# Статус-доска, чек-лист и таймлайн (widget)

Запрос: «Покажи статусы релиза и план на неделю».

```widget
{"type":"panel","title":"Релиз","children":[{"type":"status_board","groups":[{"label":"Готово","value":5,"tone":"done","share":50},{"label":"В работе","value":3,"tone":"inprog","share":30},{"label":"Блок","value":2,"tone":"block","share":20}]},{"type":"checklist","title":"Шаги","items":[{"text":"Собрать релиз","done":true},{"text":"Проверить на телефоне","done":false},{"text":"Отметить в Linear","done":false}]},{"type":"timeline","title":"Неделя","items":[{"date":"Пн","label":"Сборка","state":"done"},{"date":"Ср","label":"Проверка","state":"inprog"},{"date":"Пт","label":"Релиз","state":"future"}]}]}
```
