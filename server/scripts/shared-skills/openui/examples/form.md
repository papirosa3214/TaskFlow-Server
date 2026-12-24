# Форма

```openui-swift
$name = ""
root = Col([
  Title("Новое дело"),
  Input($name, "Название", placeholder: "Например, позвонить клиенту"),
  Button("Сохранить", @ToAssistant("Название", $name))
])
```
