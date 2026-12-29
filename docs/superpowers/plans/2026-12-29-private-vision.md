# MAK-501 — план реализации

Цель: камера iPhone → локальный WebRTC → Windows RTX → события в TaskFlow.
Архитектура: см. ../specs/2026-12-29-private-vision-design.md.

- [x] Этап 1: server/src/lib/visionTokens.ts, server/test/visionTokens.test.ts. Закрепить изолированный приватный endpoint, отдельные ключи, короткие токены камеры и анализатора. Тесты: облако, общие ключи, только камера, только подписка/данные, уникальные комнаты. Целевой vitest.
- [x] Этап 2 (изолированные тесты, не production): приватный LiveKit тестовый стенд (не production), auth маршруты start/stop/claim с owner/chat binding, bounded state/revocation. Тесты чужих комнат, истечения и гонок.
- [x] Этап 3 (синтетический тест GPU, лицензию продукта ещё проверить): Windows local subscriber, latest frame без записи, события и synthetic media; измерить реальную частоту, задержку и ресурсы, выбрать разрешённую лицензию.
- [ ] Этап 4: native iOS отдельная кнопка и preview, lifecycle stop, локальная Apple Vision pose/hand/animal, bounded события. CI и физический тест отдельно.
- [ ] Этап 5 (инструмент и серверные тесты готовы, CI/rollout впереди): события в контекст Помощника по запросу, авторизация; CI, обзор PR и согласованный rollout.
