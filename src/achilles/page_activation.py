"""Per-page invocation admission and exclusive activation in the store's process."""

import asyncio
import threading
from contextlib import contextmanager, suppress


class ActivationError(Exception):
    pass


class ActivationGate:
    def __init__(self, grace=2, cancel_timeout=25):
        self.grace = grace
        self.cancel_timeout = cancel_timeout
        self._condition = threading.Condition()
        self._closed = set()
        self._blocked = set()
        self._calls = {}

    async def run(self, page_id, invoke):
        with self._condition:
            if page_id in self._blocked:
                raise ActivationError("activation_cleanup_failed")
            if page_id in self._closed:
                raise ActivationError("activation_in_progress")
            task = asyncio.create_task(invoke())
            self._calls.setdefault(page_id, set()).add(task)
            task.add_done_callback(lambda done: self._finished(page_id, done))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            if asyncio.current_task().cancelling():
                self._cancel(task)
                with suppress(asyncio.CancelledError):
                    await asyncio.shield(task)
                raise
            raise ActivationError("activation_cancelled") from None

    def registered(self, page_id, task):
        with self._condition:
            return page_id not in self._blocked and task in self._calls.get(page_id, ())

    @staticmethod
    def _cancel(task):
        if not task.done() and not task.cancelling():
            task.cancel()

    def _finished(self, page_id, task):
        with self._condition:
            calls = self._calls[page_id]
            calls.remove(task)
            if not calls:
                del self._calls[page_id]
                self._condition.notify_all()

    @contextmanager
    def activate(self, page_id):
        """Run off the event loop; do not open a write transaction before draining."""
        with self._condition:
            if page_id in self._blocked:
                raise ActivationError("activation_cleanup_failed")
            if page_id in self._closed:
                raise ActivationError("activation_in_progress")
            self._closed.add(page_id)
        try:
            with self._condition:

                def empty():
                    return page_id not in self._calls

                if not self._condition.wait_for(empty, self.grace):
                    for task in self._calls[page_id]:
                        task.get_loop().call_soon_threadsafe(self._cancel, task)
                    if not self._condition.wait_for(empty, self.cancel_timeout):
                        raise ActivationError("activation_drain_timeout")
                if page_id in self._blocked:
                    raise ActivationError("activation_cleanup_failed")
            yield
        finally:
            with self._condition:
                self._closed.remove(page_id)

    def block(self, page_id):
        """Fail closed if a cancelled runner could not be removed."""
        with self._condition:
            self._blocked.add(page_id)
