"""Traffic counters and recent destinations in the desktop interface."""
import time
import tkinter as tk
from tkinter import ttk

from usage import UsageError


PAGE_SIZE = 100


def _bytes(value):
    if value is None:
        return "—"
    for unit in ("B", "KB", "MB", "GB", "TB", "PB"):
        if value < 1000 or unit == "PB":
            return f"{value:.0f} B" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1000


def _site_volumes(row):
    if row.get("direct_up") is None:
        return (None,) * 5
    upload = row["direct_up"] + row["proxy_up"]
    download = row["direct_down"] + row["proxy_down"]
    return (upload + download, upload, download, row["proxy_up"] + row["proxy_down"],
            row["direct_up"] + row["direct_down"])


def _site_order(row):
    total = _site_volumes(row)[0]
    return -(total if total is not None else -1), -row["last_seen"], row["site"]


class TrafficView(ttk.Frame):
    def __init__(self, parent, scale, store):
        super().__init__(parent)
        self.store = store
        self.columnconfigure(0, weight=1)
        self.rowconfigure(1, weight=1)
        self.rows = {}
        self.session_rows = []
        self.usage_unavailable = False
        self.site_error = False
        self.session_message = ""
        self.period = tk.StringVar(master=self, value="session")
        self.month = time.strftime("%Y-%m")
        self.site_offset = 0
        self.revision = None
        self.sites_dirty = False
        self.read_sites_at = 0
        self.retry_totals_at = 0

        summary = tk.Frame(self, background="white", padx=8, pady=3)
        summary.grid(row=0, column=0, columnspan=2, sticky="ew", pady=(0, 5))
        for row, direction in enumerate(("上传", "下载"), 1):
            tk.Label(summary, text=direction, bg="white", fg="#546a62",
                     font=("Microsoft YaHei UI", 9)).grid(row=row, column=0, sticky="w", padx=(2, 12))
        self.metrics = {}
        periods = ((None, "实时速度", "upload_bps", "download_bps"), ("session", "本次连接", "upload_total", "download_total"),
                   ("month", "本月累计", "month_upload", "month_download"), ("lifetime", "历史累计", "lifetime_upload", "lifetime_download"))
        for col, (period, caption, up, down) in enumerate(periods, 1):
            summary.columnconfigure(col, weight=1, uniform="traffic")
            if period:
                header = tk.Radiobutton(summary, text=caption, variable=self.period, value=period,
                                        command=self._choose_period, background="white", activebackground="#e7f1ed",
                                        foreground="#17342c", selectcolor="white", font=("Microsoft YaHei UI", 9))
            else:
                header = tk.Label(summary, text=caption, bg="white", fg="#546a62", font=("Microsoft YaHei UI", 9))
            header.grid(row=0, column=col, sticky="w")
            for row, key in enumerate((up, down), 1):
                self.metrics[key] = tk.StringVar(master=self, value="—")
                tk.Label(summary, textvariable=self.metrics[key], bg="white", fg="#17342c",
                         font=("Microsoft YaHei UI", 11, "bold")).grid(row=row, column=col, sticky="w")

        columns = (("site", "网站", 152, 120, "w"),
                   ("total", "总用量 ↓", 85, 70, "e"),
                   ("upload", "上传", 74, 66, "e"),
                   ("download", "下载", 74, 66, "e"),
                   ("proxy", "代理用量", 82, 72, "e"),
                   ("direct", "直连用量", 82, 72, "e"),
                   ("count", "连接次数", 70, 65, "center"),
                   ("last_seen", "最近活动时间", 150, 147, "center"),
                   ("host", "最近域名 / IP", 200, 140, "w"),
                   ("route", "最近使用的线路", 170, 95, "w"))
        self.table = ttk.Treeview(self, columns=[col[0] for col in columns], show="headings",
                                  style="Nodes.Treeview", height=4, selectmode="browse")
        for key, title, width, minimum, anchor in columns:
            self.table.heading(key, text=title, anchor=anchor)
            self.table.column(key, width=round(width * scale), minwidth=round(minimum * scale),
                              anchor=anchor, stretch=key in ("site", "host", "route"))
        vertical = ttk.Scrollbar(self, orient="vertical", command=self.table.yview)
        horizontal = ttk.Scrollbar(self, orient="horizontal", command=self.table.xview)
        self.table.configure(yscrollcommand=vertical.set, xscrollcommand=horizontal.set)
        self.table.grid(row=1, column=0, sticky="nsew")
        vertical.grid(row=1, column=1, sticky="ns")
        horizontal.grid(row=2, column=0, sticky="ew")
        self.empty = tk.Label(self.table, background="white", foreground="#546a62")
        self.table.bind("<<TreeviewSelect>>", lambda _: self._status(self.session_message))
        footer = ttk.Frame(self)
        footer.grid(row=3, column=0, columnspan=2, sticky="ew")
        footer.columnconfigure(0, weight=1)
        self.notice = ttk.Label(footer, anchor="w", padding=(6, 2))
        self.notice.grid(row=0, column=0, sticky="ew")
        self.notice.bind("<Configure>", lambda e: self.notice.configure(wraplength=max(80, e.width - 12)))
        self.pager = ttk.Frame(footer)
        self.pager.grid(row=0, column=1, sticky="e")
        self.prev_page = ttk.Button(self.pager, text="上一页", command=lambda: self._move_page(-1))
        self.prev_page.pack(side="left")
        self.page_label = ttk.Label(self.pager)
        self.page_label.pack(side="left", padx=5)
        self.next_page = ttk.Button(self.pager, text="下一页", command=lambda: self._move_page(1))
        self.next_page.pack(side="left")
        self.pager.grid_remove()
        self.pause("连接后可查看本次访问记录")
        self._read_totals()

    def reset(self):
        self.session_rows = []
        self.revision = None
        if self.period.get() == "session":
            self._set_rows([])
        for key in ("upload_total", "download_total"):
            self.metrics[key].set("—")
        self.pause("正在等待内核")

    def pause(self, message):
        self.metrics["upload_bps"].set("—")
        self.metrics["download_bps"].set("—")
        self._status(message)

    def show_usage(self, totals):
        self.usage_unavailable = totals is None
        for key in ("month_upload", "month_download", "lifetime_upload", "lifetime_download"):
            self.metrics[key].set(_bytes(totals[key]) if totals is not None else "—")
        self._status(self.session_message)

    def _read_totals(self):
        try:
            totals = self.store.totals()
        except UsageError:
            totals = None
        if self.usage_unavailable and totals is not None:
            self.sites_dirty = True
        self.show_usage(totals)
        self.retry_totals_at = time.monotonic() + 5

    def refresh_storage(self):
        """Refresh a rolled-over calendar month even if the client is disconnected."""
        month = time.strftime("%Y-%m")
        now = time.monotonic()
        if month != self.month:
            self.month = month
            self._read_totals()
            if self.period.get() == "month":
                self._choose_period()
        elif self.usage_unavailable and now >= self.retry_totals_at:
            self._read_totals()
        if self.period.get() != "session" and self.sites_dirty and now >= self.read_sites_at:
            self._read_sites()

    def _choose_period(self):
        self.site_offset = 0
        self.site_error = False
        if self.period.get() == "session":
            self.table.configure(displaycolumns="#all")
            self.pager.grid_remove()
            self._set_rows(self.session_rows)
            self._status(self.session_message)
        else:
            self.table.configure(displaycolumns=("site", "total", "upload", "download", "proxy", "direct",
                                                 "count", "last_seen"))
            self._read_sites()

    def _move_page(self, direction):
        self.site_offset = max(0, self.site_offset + PAGE_SIZE * direction)
        self._read_sites()

    def _read_sites(self):
        try:
            page = self.store.site_page(self.period.get(), offset=self.site_offset, limit=PAGE_SIZE)
        except UsageError:
            self.site_error = self.sites_dirty = True
            self.read_sites_at = time.monotonic() + 5
            self.pager.grid_remove()
            self._set_rows([])
        else:
            self.site_error = self.sites_dirty = False
            self.read_sites_at = time.monotonic() + 1
            self._set_rows(page["rows"])
            pages = (page["total"] + PAGE_SIZE - 1) // PAGE_SIZE
            if pages > 1:
                self.pager.grid()
                self.page_label.configure(text=f"{self.site_offset // PAGE_SIZE + 1} / {pages}")
                self.prev_page.state(["!disabled"] if self.site_offset else ["disabled"])
                self.next_page.state(["!disabled"] if self.site_offset + PAGE_SIZE < page["total"] else ["disabled"])
            else:
                self.pager.grid_remove()
        self._status(self.session_message)

    def _status(self, message=""):
        self.session_message = message
        scope = "网站按域名归类，包含应用后台连接。网站用量从启用此功能时累计。"
        selected = self.table.selection()
        row = self.rows.get(selected[0]) if selected else None
        if row and row.get("direct_up") is not None:
            scope = (f"直连上传 {_bytes(row['direct_up'])}、下载 {_bytes(row['direct_down'])}　"
                     f"代理上传 {_bytes(row['proxy_up'])}、下载 {_bytes(row['proxy_down'])}")
        if self.usage_unavailable:
            scope = "本月和历史统计暂时无法读写。　" + scope
        if self.period.get() != "session":
            message = ("网站记录暂时无法读取" if self.site_error else
                       ("本月还没有访问记录" if self.period.get() == "month" else "尚无历史访问记录"))
            if self.rows:
                message = ""
        if self.rows:
            self.empty.place_forget()
            self.notice.configure(text=f"{message}　·　{scope}" if message else scope)
        else:
            self.empty.configure(text=message or "等待应用发起连接")
            self.empty.place(relx=.5, rely=.58, anchor="center")
            self.notice.configure(text=scope)

    def show(self, snapshot):
        if "usage" in snapshot:
            totals = snapshot["usage"]
            if totals is None or totals["month"] == self.month:
                self.show_usage(totals)
            else:
                self._read_totals()
        revision = snapshot.get("usage_revision")
        if revision is not None and revision != self.revision:
            self.revision = revision
            self.sites_dirty = True
        rates_available = snapshot["rates_available"]
        for key in ("upload_bps", "download_bps"):
            rate = snapshot[key]
            self.metrics[key].set(f"{_bytes(rate)}/s" if rates_available and rate is not None else "—")
        for key in ("upload_total", "download_total"):
            if snapshot[key] is not None:
                self.metrics[key].set(_bytes(snapshot[key]))

        self.session_rows = sorted(snapshot["destinations"], key=_site_order)
        if self.period.get() == "session":
            self._set_rows(self.session_rows)
        messages = []
        if not rates_available:
            messages.append("正在等待流量采样")
        if not snapshot["history_available"]:
            messages.append("访问记录正在重连")
        self._status(" · ".join(messages))

    def _set_rows(self, rows):
        latest = {row["site"]: row for row in rows}
        for site in self.rows.keys() - latest.keys():
            self.table.delete(site)
        for site, row in latest.items():
            if self.rows.get(site) == row:
                continue
            seen = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(row["last_seen"]))
            route = row.get("route", "")
            volumes = tuple(_bytes(n) for n in _site_volumes(row))
            values = (site, *volumes, str(row["count"]), seen, row.get("host", ""),
                      "直连" if route == "DIRECT" else route)
            if site in self.rows:
                self.table.item(site, values=values)
            else:
                self.table.insert("", "end", iid=site, values=values)
        if tuple(latest) != tuple(self.rows):
            self.table.set_children("", *latest)
        self.rows = latest
