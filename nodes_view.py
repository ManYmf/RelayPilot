"""Node diagnostics for the desktop client. All widget updates run on the Tk thread."""
import time
import tkinter as tk
from tkinter import ttk


def _metrics(row):
    def milliseconds(value):
        return "—" if value is None else f"{value:g} ms"

    checked = row["last_checked"]
    total = row["total"]
    failures = row["failures"]
    return (
        ("当前 · " if row["active"] else "") + row["name"],
        time.strftime("%m-%d %H:%M:%S", time.localtime(checked)) if checked is not None else "—",
        milliseconds(row["median_ms"]),
        milliseconds(row["jitter_ms"]),
        str(row["timeouts"]),
        f"{failures / total:.0%} ({failures}/{total})" if total else "—",
        row["reason"],
    )


class NodeView(ttk.Frame):
    def __init__(self, parent, request_scan, scale):
        super().__init__(parent)
        self.request_scan = request_scan
        self.scan_state = None
        self.rows = {}
        self.active = None
        self.columnconfigure(0, weight=1)
        self.rowconfigure(1, weight=1)

        bar = ttk.Frame(self)
        bar.grid(row=0, column=0, columnspan=2, sticky="ew", padx=6, pady=4)
        self.button = ttk.Button(bar, text="立即全测", command=self._start_scan)
        self.button.pack(side="left")
        self.progress = tk.StringVar(master=self)
        ttk.Label(bar, textvariable=self.progress).pack(side="left", padx=10)
        ttk.Label(bar, text="统计范围 · 最近 5 分钟").pack(side="right", padx=6)

        columns = (
            ("name", "节点", 185, 130, "w"),
            ("checked", "最近检测", 109, 109, "center"),
            ("median", "中位延迟", 75, 75, "e"),
            ("jitter", "抖动", 65, 65, "e"),
            ("timeouts", "超时次数", 69, 69, "center"),
            ("failure", "失败率", 100, 100, "center"),
            ("reason", "选择 / 跳过原因", 225, 168, "w"),
        )
        self.table = ttk.Treeview(self, columns=[c[0] for c in columns], show="headings",
                                  selectmode="browse", height=4, style="Nodes.Treeview")
        for key, title, width, minimum, anchor in columns:
            self.table.heading(key, text=title, anchor="w" if anchor == "w" else "center")
            self.table.column(key, width=round(width * scale), minwidth=round(minimum * scale),
                              anchor=anchor, stretch=key in ("name", "reason"))
        self.table.tag_configure("active", foreground="#12533c", background="#e2f2e9")
        vertical = ttk.Scrollbar(self, orient="vertical", command=self.table.yview)
        horizontal = ttk.Scrollbar(self, orient="horizontal", command=self.table.xview)
        self.table.configure(yscrollcommand=vertical.set, xscrollcommand=horizontal.set)
        self.table.grid(row=1, column=0, sticky="nsew")
        vertical.grid(row=1, column=1, sticky="ns")
        horizontal.grid(row=2, column=0, sticky="ew")

        self.reason = ttk.Label(self, anchor="w", padding=(6, 2))
        self.reason.grid(row=3, column=0, columnspan=2, sticky="ew")
        self.bind("<Configure>", lambda event: self.reason.configure(wraplength=max(80, event.width - 16)))
        self.table.bind("<<TreeviewSelect>>", self._show_reason)
        self.reset("连接后可检测全部节点")

    def reset(self, message):
        self.rows = {}
        self.active = self.scan_state = None
        self.table.delete(*self.table.get_children())
        self.button.state(["disabled"])
        self.progress.set(message)
        self.reason.configure(text="")

    def _start_scan(self):
        if self.scan_state in ("idle", "done"):
            self.scan_state = "pending"
            self.button.state(["disabled"])
            self.progress.set("正在请求全测…")
            self.request_scan()

    def _show_reason(self, event=None):
        selected = self.table.selection()
        row = self.rows.get(selected[0]) if selected else None
        self.reason.configure(text=row["reason"] if row else "")

    def show(self, nodes, scan):
        rows = {row["name"]: row for row in nodes}
        for removed in self.rows.keys() - rows.keys():
            self.table.delete(removed)
        for name, row in rows.items():
            if self.rows.get(name) == row:
                continue
            options = dict(values=_metrics(row), tags=("active",) if row["active"] else ())
            if name in self.rows:
                self.table.item(name, **options)
            else:
                self.table.insert("", "end", iid=name, **options)
        self.rows = rows
        active = next((row["name"] for row in nodes if row["active"]), None)
        if active and active != self.active:
            self.table.move(active, "", 0)
        self.active = active
        self._show_reason()

        state = scan["state"]
        # Idle/done snapshots may already be queued when the user clicks.
        if self.scan_state == "pending" and state != "running":
            return
        self.scan_state = state
        self.button.state(["disabled"] if state == "running" else ["!disabled"])
        if state == "idle":
            self.progress.set("尚未全测")
        else:
            caption = "全测中" if state == "running" else "全测完成"
            self.progress.set(f"{caption} · {scan['checked']} / {scan['total']}")
