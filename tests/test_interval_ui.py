import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app


@unittest.skipUnless(sys.platform == "win32", "Windows desktop interface")
class IntervalSelectionTest(unittest.TestCase):
    def test_change_while_connected_and_restore_after_reopening(self):
        import tkinter as tk
        from tkinter import ttk
        loop = tk.Tk.mainloop

        def widgets(widget):
            for child in widget.winfo_children():
                yield child
                yield from widgets(child)

        selects = []

        def exercise(root):
            root.withdraw()
            try:
                controls = list(widgets(root))
                buttons = {int(item.cget("value")): item for item in controls
                           if isinstance(item, ttk.Radiobutton)}
                self.assertEqual(set(buttons), {0, 10, 30, 60})
                selects.append(next(seconds for seconds, item in buttons.items()
                                    if item.instate(["selected"])))
                if len(selects) == 1:
                    buttons[30].invoke()
                    self.assertEqual(json.loads(preferences.read_text(encoding="utf-8"))["latency_interval"], 30)
                    next(item for item in controls if isinstance(item, ttk.Button)
                         and item.cget("text") == "连接并启用系统代理").invoke()
                    self.assertEqual(connection.call_args.kwargs["latency_interval"], 30)
                    buttons[0].invoke()
                    connection.return_value.set_latency_interval.assert_called_once_with(0)
                    connection.assert_called_once()
                    publish = connection.call_args.args[3]
                    publish(dict(state="已连接", current="test", eligible=2, adaptive_interval=60))
                    root.after(220, root.quit)
                    loop(root)
                    self.assertEqual(root.getvar(buttons[0].cget("textvariable")), "自动（当前 60 秒）")
            finally:
                for timer in root.tk.call("after", "info"):
                    root.after_cancel(timer)
                root.destroy()

        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            profile = directory / "nodes.yaml"
            profile.touch()
            preferences = directory / "preferences.json"
            settings = dict(profile=str(profile), port=23456)
            preferences.write_text(json.dumps(settings), encoding="utf-8")
            with patch.object(app, "DATA", directory), patch.object(tk.Tk, "mainloop", exercise), \
                 patch("profiles.default_core", return_value=directory / "core"), \
                 patch("connection.Connection") as connection:
                app.desktop()
                app.desktop()
            self.assertEqual(selects, [10, 0])
            self.assertEqual(json.loads(preferences.read_text(encoding="utf-8")), {**settings, "latency_interval": 0})
