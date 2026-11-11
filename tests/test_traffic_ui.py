import sys
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


@unittest.skipUnless(sys.platform == "win32", "Windows desktop interface")
class TrafficPageTest(unittest.TestCase):
    def test_saved_usage_can_be_viewed_and_paged_before_connecting(self):
        import tkinter as tk
        from traffic_view import TrafficView
        from usage import UsageError, UsageStore

        with tempfile.TemporaryDirectory() as folder:
            store = UsageStore(Path(folder) / "usage.sqlite3")
            now = time.time()
            month = time.strftime("%Y-%m", time.localtime(now))
            previous = datetime.fromtimestamp(now).replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp() - 1
            store.record("old", 23, 54, previous, batch_id=1, sites=[
                dict(site="earlier.example", month=time.strftime("%Y-%m", time.localtime(previous)),
                     count=2, last_seen=previous)])
            store.record("new", 81, 92, now, batch_id=1, sites=[
                dict(site=f"site-{i}.example", month=month, count=i + 1, last_seen=now + i / 1000)
                for i in range(101)])
            root = tk.Tk()
            root.withdraw()
            try:
                with patch.object(store, "totals", side_effect=UsageError()):
                    page = TrafficView(root, 1, store)
                self.assertEqual(page.metrics["month_upload"].get(), "—")
                self.assertIn("暂时无法读写", page.notice["text"])
                page.retry_totals_at = 0
                page.refresh_storage()
                self.assertEqual(page.metrics["month_upload"].get(), "81 B")
                self.assertEqual(page.metrics["lifetime_download"].get(), "146 B")
                buttons = {child["value"]: child for tab in page.winfo_children()
                           for child in tab.winfo_children() if isinstance(child, tk.Radiobutton)}
                buttons["month"].invoke()
                self.assertEqual(page.table["displaycolumns"], ("site", "total", "upload", "download", "proxy",
                                                                "direct", "count", "last_seen"))
                self.assertEqual(len(page.table.get_children()), 100)
                page.next_page.invoke()
                self.assertEqual(page.table.get_children(), ("site-0.example",))
                buttons["lifetime"].invoke()
                page.next_page.invoke()
                page.reset()
                self.assertEqual(page.table.get_children(), ("site-0.example", "earlier.example"))
                self.assertEqual(page.table.set("earlier.example", "count"), "2")
                self.assertEqual(page.table.set("earlier.example", "total"), "—")
                buttons["session"].invoke()
                self.assertEqual(page.table.get_children(), ())
                self.assertEqual(page.metrics["lifetime_download"].get(), "146 B")
            finally:
                root.destroy()

    def test_live_events_route_to_the_page_and_history_lasts_until_next_connect(self):
        import tkinter as tk
        from tkinter import ttk
        import app
        from traffic_view import TrafficView

        loop = tk.Tk.mainloop
        def exercise(root):
            root.withdraw()
            def widgets(widget):
                for child in widget.winfo_children():
                    yield child
                    yield from widgets(child)

            def refresh():
                root.after(150, root.quit)
                loop(root)

            try:
                controls = list(widgets(root))
                page = next(widget for widget in controls if isinstance(widget, TrafficView))
                self.assertEqual(page.master.tab(page, "text"), "流量监控")
                toggle = next(widget for widget in controls if isinstance(widget, ttk.Button)
                              and widget.cget("text") == "连接并启用系统代理")
                toggle.invoke()
                self.assertTrue(connection.call_args.kwargs["traffic_monitoring"])
                publish = connection.call_args.args[3]
                row = dict(site="哔哩哔哩（B站）", host="www.bilibili.com", route="DIRECT",
                           count=1, last_seen=1_700_000_000)
                snap = dict(upload_bps=1250, download_bps=2000, upload_total=3010,
                            download_total=100_000, destinations=[row], rates_available=True,
                            history_available=True)
                publish({"traffic": snap})
                refresh()
                self.assertEqual(page.table.set(row["site"], "route"), "直连")
                self.assertEqual(page.metrics["download_bps"].get(), "2.0 KB/s")

                publish(dict(state="正在启动内核", current=None))
                refresh()
                self.assertEqual(page.metrics["download_bps"].get(), "—")
                self.assertEqual(page.metrics["download_total"].get(), "100.0 KB")
                self.assertEqual(page.table.get_children(), (row["site"],))
                measured = {**row, "host": "api.bilibili.com", "count": 2, "last_seen": row["last_seen"] + 5,
                            "direct_up": 1100, "direct_down": 2000, "proxy_up": 300, "proxy_down": 200}
                publish({"traffic": {**snap, "destinations": [
                    {**measured, "site": "other.example", "direct_down": 0, "last_seen": row["last_seen"] + 9},
                    measured]}})
                publish(dict(state="已断开", current=None, done=True))
                refresh()
                self.assertEqual(page.table.get_children(), (row["site"], "other.example"))
                values = [page.table.set(row["site"], column) for column in ("total", "upload", "download", "proxy", "direct")]
                self.assertEqual(values, ["3.6 KB", "1.4 KB", "2.2 KB", "500 B", "3.1 KB"])
                self.assertEqual(page.table.set(row["site"], "host"), "api.bilibili.com")
                self.assertEqual(page.table.set(row["site"], "count"), "2")
                self.assertEqual(page.metrics["download_bps"].get(), "—")
                toggle.invoke()
                self.assertEqual(page.table.get_children(), ())
                self.assertEqual(page.metrics["download_total"].get(), "—")
            finally:
                for timer in root.tk.call("after", "info"):
                    root.after_cancel(timer)
                root.destroy()

        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp)
            profile = directory / "nodes.yaml"
            profile.touch()
            with patch.object(app, "DATA", directory), patch.object(tk.Tk, "mainloop", exercise), \
                 patch("profiles.default_profile", return_value=profile), \
                 patch("profiles.default_core", return_value=directory / "core"), \
                 patch("connection.Connection") as connection:
                app.desktop()
