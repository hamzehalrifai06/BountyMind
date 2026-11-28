"""Injectable clock so tests can control time deterministically (no real sleeps)."""

import time


def get_now() -> int:
    return int(time.time())
