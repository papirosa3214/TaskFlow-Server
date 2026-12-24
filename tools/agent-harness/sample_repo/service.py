"""A tiny package used as the demo workspace."""


def handle_request(payload):
    return {"ok": True, "echo": payload}


def handle_request_batch(items):
    return [handle_request(i) for i in items]
