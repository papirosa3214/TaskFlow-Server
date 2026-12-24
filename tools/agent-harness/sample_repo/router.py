"""Routing helpers."""


def handle_request_with_retry(payload, attempts=3):
    for _ in range(attempts):
        result = handle_request(payload)
        if result["ok"]:
            return result
    return {"ok": False}
