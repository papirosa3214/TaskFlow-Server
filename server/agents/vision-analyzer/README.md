# Локальное машинное зрение (MAK-501)

## Граница системы

TaskFlow владеет отдельной комнатой зрения и её метаданными, LiveKit Server размещён **на Windows рядом с RTX**, а голосовой LiveKit Cloud никак не участвует. VM выдаёт ограниченные JWT, проверяет владельца и исходный чат. При включённой камере выполняется heartbeat каждые 10 с; потеря связи прекращает сессию через 30 с. Остановленный телефон не переподключает камеру автоматически. Самостоятельный LiveKit не отзывает уже выданные короткие JWT при удалении комнаты; токены ограничены уникальной комнатой, сроком 5 минут и назначением. Нельзя утверждать криптографический отзыв. Воркера нельзя запускать с облачным URL.

## Развёртывание после приёмки

На Windows запустить self-hosted LiveKit 1.14.1 (проверенный релиз), signaling bind только на 127.0.0.1:17880. RTC `node_ip` и `ips.includes` — адрес интерфейса Tailscale Windows, UDP 17882; не слушать публичные интерфейсы, не включать recording/egress/agent dispatch. Секреты генерировать и хранить локально, не в Git. Проверять действительные ACL и кандидаты перед запуском. Работоспособность loopback ICE в Windows не предполагается: тест с реальным Tailscale IP прошёл. В тесте задан локальный STUN placeholder, исключающий публичный STUN; при необходимости отдельный приватный STUN. Реальную мобильную сеть, NAT/IPv6 и отключение связи проверять отдельно.

На VM поднять SSH forwarding 127.0.0.1:17883 → Windows 127.0.0.1:17880 и reverse forwarding Windows 127.0.0.1:17884 → VM 127.0.0.1:17884, затем private `tailscale serve --bg --https=<свободный-порт> http://127.0.0.1:17883`. Проверить Serve status и отсутствие AllowFunnel на этом порту. Так защищённый WSS signaling идёт через VM, а медиа непосредственно на Windows через Tailscale. Mac не является мостом. SSH-туннель должен перезапускаться штатно, без незапрошенного публичного listener.

Серверные env отдельны от голосовых: `VISION_LIVEKIT_URL` (только wss к tailnet DNS), `VISION_LIVEKIT_ADMIN_URL` (только HTTP 127.0.0.1:<порт> приватного SSH forward), `VISION_LIVEKIT_API_KEY`, `VISION_LIVEKIT_API_SECRET` (не голосовые), `VISION_ANALYZER_SECRET` (другой локальный секрет 32+). Без полной конфигурации маршруты отключены. Обратный RPC RoomService не выходит в интернет.

## Анализатор

Поставить Python `livekit==1.4.0` и зависимые библиотеки в отдельное окружение GPU, не менять Ollama/TTS. `VISION_CONTROL_URL` — http://127.0.0.1:17884 (Windows loopback через обратный SSH forward в выделенный VM loopback listener; claim/event отсутствуют в основном API TaskFlow; проверяется bearer и peer loopback), `VISION_ANALYZER_SECRET` — выделенный секрет, `VISION_DETECTOR_MODULE` — заранее установленный локальный модуль с `detect(Frame) -> list[dict]`. В модуль передаются исключительно локальные RGB-кадры; ответ: label, confidence, x,y,w,h нормализованные. `VISION_LOCAL_SIGNAL_URL` — ws://127.0.0.1:17880. Запуск `python analyzer.py`; вход только на выданную сервером сессию, никакого автозахвата камеры; одна очередь последнего кадра, один GPU-вызов, максимум 32 объекта; результат по data channel и авторизованному API. Не записывать видео, логировать типы ошибок без токенов. Инструмент `taskflow_vision_snapshot` в обоих режимах Помощника читает актуальные сводки текущего личного чата владельца, не кадры и не координаты суставов. В iOS жесты и движение основаны на эвристиках геометрии, а не гарантированном распознавании действий.

YOLOE установлен владельцу отдельно для эксплуатации/тестирования. В репозитории нет кода/весов Ultralytics или автоматически скачиваемых моделей. Для распространения закрытого продукта отдельно подтвердить права на выбранную модель/коммерческую лицензию или выбрать разрешённый детектор. Generic analyzer не привязан к производителю.

## Проверки

`python3 -m unittest test_analyzer` в этой папке, целевые `server/test/vision*.test.ts` и `secretaryVisionRoutes.test.ts`; TypeScript tsc. 29.12 проверены отдельно: VM→Windows WebRTC синтетика, WSS через private VM Serve/SSH forwarding, GPU-only YOLOE, реальный worker выдал JSON-событие camera participant и test control endpoint, без личных кадров. Тестовые сервисы и Serve маршруты остановлены. Это не физический iPhone-тест, не production deployment, не измерение частоты реального мобильного потока.

Дополнительный сквозной smoke 09:51: реальный start → JWT camera-only, worker claim через выделенный reverse SSH loopback, WSS синтетический publisher → RTX worker → серверный snapshot sequence 22 и camera data channel 22 события, owner stop очистил snapshot, отключил camera participant, worker завершил сессию. Прямой вход Windows→VM Hyper-V не работал, потому заменён двусторонним SSH-туннелем. Это не физический iPhone-тест.
