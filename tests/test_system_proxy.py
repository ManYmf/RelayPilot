import tempfile
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from system_proxy import ProxyLease, Settings, WindowsProxy


class MemoryProxy:
    def __init__(self):
        self.settings = Settings(13, "old.example:80")

    def read(self):
        return self.settings

    def write(self, settings):
        self.settings = settings


class ProxyLeaseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.backend = MemoryProxy()
        self.lease = ProxyLease(Path(tmp.name), self.backend)

    def test_restores_proxy_and_auto_configuration_flags(self):
        before = self.backend.read()
        self.lease.acquire(17897, "first", lambda: None)
        self.assertEqual(self.backend.read(), Settings(3, "127.0.0.1:17897"))
        self.lease.release("first")
        self.assertEqual(self.backend.read(), before)

    def test_another_clients_changes_are_preserved(self):
        self.lease.acquire(17897, "first", lambda: None)
        external = Settings(3, "127.0.0.1:8888")
        self.backend.write(external)
        self.lease.release("first")
        self.assertEqual(self.backend.read(), external)

    def test_manual_disable_or_pac_keeps_new_flags_and_recovers_saved_server(self):
        before = self.backend.read()
        for flags in (1, 5, 9, 13):
            with self.subTest(flags=flags):
                self.backend.settings = before
                self.lease.acquire(17897, "first", lambda: None)
                self.backend.settings = Settings(flags, "127.0.0.1:17897")
                self.lease.release("first")
                self.assertEqual(self.backend.read(), Settings(flags, before.server))

    def test_external_pac_and_different_server_are_preserved_together(self):
        self.lease.acquire(17897, "first", lambda: None)
        external = Settings(5, "elsewhere.example:80")
        self.backend.settings = external
        self.lease.release("first")
        self.assertEqual(self.backend.read(), external)

    def test_partial_acquire_restores_flags_if_only_flags_applied(self):
        before = self.backend.read()
        write = self.backend.write
        def partial(settings):
            self.backend.write = write
            self.backend.settings = Settings(settings.flags, before.server)
            raise OSError("partial write")
        self.backend.write = partial
        with self.assertRaises(OSError):
            self.lease.acquire(17897, "first", lambda: None)
        self.assertEqual(self.backend.read(), before)
        self.assertFalse(self.lease.journal.exists())

    def test_partial_restore_retried_after_restart(self):
        before = self.backend.read()
        self.lease.acquire(17897, "first", lambda: None)
        write = self.backend.write
        def partial(settings):
            self.backend.write = write
            self.backend.settings = Settings(self.backend.settings.flags, settings.server)
            raise OSError("partial restore")
        self.backend.write = partial
        with self.assertRaises(OSError):
            self.lease.release("first")
        self.assertTrue(self.lease.journal.exists())
        ProxyLease(self.lease.directory, self.backend).release(None)
        self.assertEqual(self.backend.read(), before)
        self.assertFalse(self.lease.journal.exists())

    def test_wininet_notification_failure_is_reported(self):
        with patch("system_proxy._set", side_effect=[True, False, True]) as setter:
            with self.assertRaises(OSError):
                WindowsProxy().write(Settings(3, "127.0.0.1:17897"))
        self.assertEqual([call.args[1] for call in setter.call_args_list], [75, 39, 37])

    def test_failed_restore_notification_is_retried_after_restart(self):
        before = self.backend.read()
        self.lease.acquire(17897, "first", lambda: None)
        def failed_notification(settings):
            self.backend.settings = settings
            raise OSError("notification failed")
        with patch.object(self.backend, "write", side_effect=failed_notification):
            with self.assertRaises(OSError):
                self.lease.release("first")
        self.assertEqual(self.backend.read(), before)
        self.assertTrue(self.lease.journal.exists())
        with patch.object(self.backend, "write", wraps=self.backend.write) as retry:
            ProxyLease(self.lease.directory, self.backend).release(None)
        retry.assert_called_once_with(before)
        self.assertFalse(self.lease.journal.exists())

    def test_old_watchdog_cannot_undo_new_session(self):
        before = self.backend.read()
        self.lease.acquire(17897, "first", lambda: None)
        self.lease.release("first")
        self.lease.acquire(17897, "second", lambda: None)
        self.lease.release("first")
        self.assertEqual(self.backend.read(), Settings(3, "127.0.0.1:17897"))
        self.lease.release(None)
        self.assertEqual(self.backend.read(), before)

    def test_watchdog_start_failure_leaves_previous_proxy(self):
        before = self.backend.read()
        def cannot_start():
            raise OSError("watchdog failed")
        with self.assertRaises(OSError):
            self.lease.acquire(17897, "first", cannot_start)
        self.assertEqual(self.backend.read(), before)

    def test_recovery_from_fresh_instance(self):
        before = self.backend.read()
        self.lease.acquire(17897, "first", lambda: None)
        ProxyLease(self.lease.directory, self.backend).release(None)
        self.assertEqual(self.backend.read(), before)
