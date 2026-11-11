import os
from pathlib import Path
import sys

from system_proxy import DATA, ProxyLease, file_lock, save_json, watch_parent


def desktop(auto_connect=False):
    import json
    import queue
    import threading
    import time
    import tkinter as tk
    from tkinter import filedialog, font as tkfont, messagebox, ttk

    from connection import Connection
    from monitor import AUTO_INTERVAL, LATENCY_INTERVALS
    from nodes_view import NodeView
    from profiles import ProfileError, default_core, default_profile
    from traffic_view import TrafficView
    from usage import UsageStore
    from usage_tracking import UsageHistory

    root = tk.Tk()
    root.title("RelayPilot · 自动代理")
    scale = max(1, float(root.tk.call("tk", "scaling")) * 72 / 96)
    width = min(round(955 * scale), root.winfo_screenwidth() - 32)
    height = min(round(675 * scale), root.winfo_screenheight() - 100)
    root.geometry(f"{width}x{height}")
    root.minsize(min(width, round(680 * scale)), min(height, round(535 * scale)))
    bg, ink, muted = "#f4f6f5", "#17342c", "#546a62"
    root.configure(bg=bg)
    font = "Microsoft YaHei UI"
    root.option_add("*Font", (font, 10))
    style = ttk.Style(root)
    style.theme_use("clam")
    style.configure("TEntry", padding=6, fieldbackground="white")
    style.configure("TButton", font=(font, 10), padding=(12, 7), background="#e4eae6",
                    borderwidth=0, foreground=ink)
    style.configure("Connect.TButton", font=(font, 11, "bold"), foreground="white",
                    background="#146049", padding=(21, 9))
    style.map("Connect.TButton", background=[("active", "#104b3a"), ("disabled", "#638077")])
    row_font = tkfont.Font(root=root, family=font, size=9)
    style.configure("Nodes.Treeview", font=row_font, rowheight=row_font.metrics("linespace") + 8,
                    background="white", fieldbackground="white", foreground=ink)
    style.configure("Nodes.Treeview.Heading", font=(font, 9, "bold"))
    style.configure("TNotebook.Tab", font=(font, 10), padding=(12, 5))
    style.configure("Interval.TRadiobutton", background=bg, foreground=ink, font=(font, 10))
    prefs_path = DATA / "preferences.json"
    try:
        prefs = json.loads(prefs_path.read_text(encoding="utf-8"))
        if not isinstance(prefs, dict):
            prefs = {}
    except (OSError, ValueError):
        prefs = {}

    if type(prefs.get("latency_interval")) is not int or prefs["latency_interval"] not in LATENCY_INTERVALS:
        prefs["latency_interval"] = LATENCY_INTERVALS[0]
    interval = tk.IntVar(value=prefs["latency_interval"])
    auto_caption = tk.StringVar(value="自动")
    path = tk.StringVar(value=str(default_profile(prefs.get("profile"))))
    port = tk.StringVar(value=str(prefs.get("port", 17897)))
    headline = tk.StringVar(value="就绪")
    current = tk.StringVar(value="—")
    latency = tk.StringVar(value="—")
    switches = tk.StringVar(value="0")
    proxy = tk.StringVar(value="未接管")
    detail = tk.StringVar(value="等待连接")
    entries = queue.Queue()
    worker = connection = stop = scan_request = None
    closing = False
    previous = None

    def label(parent, *, value=None, text="", size=10, bold=False, color=ink, background=bg, **kw):
        return tk.Label(parent, text=text, textvariable=value, font=(font, size, "bold" if bold else "normal"),
                        bg=background, fg=color, anchor="w", **kw)

    main = tk.Frame(root, background=bg, padx=22, pady=12)
    main.pack(fill="both", expand=True)
    top = tk.Frame(main, bg=bg)
    top.pack(fill="x", pady=(0, 8))
    label(top, text="RelayPilot", size=22, bold=True).pack(side="left")
    label(top, text="自动代理", size=11, color=muted).pack(side="left", padx=12, anchor="s", pady=5)

    panel = tk.Frame(main, bg="#173e33", padx=18, pady=12)
    panel.pack(fill="x")
    label(panel, value=headline, size=15, bold=True, color="#ffffff", background="#173e33",
          wraplength=630).pack(fill="x")
    route = tk.Frame(panel, bg="#173e33")
    route.pack(fill="x", pady=(4, 0))
    label(route, value=detail, size=9, color="#beead5", background="#173e33").pack(side="right", padx=(10, 0))
    label(route, value=current, size=12, color="#beead5", background="#173e33").pack(side="left", fill="x", expand=True)

    stats = tk.Frame(main, bg=bg)
    stats.pack(fill="x", pady=8)
    for col, (name, value) in enumerate([("系统代理", proxy), ("探测延迟", latency), ("自动切换次数", switches)]):
        stats.columnconfigure(col, weight=1, uniform="stats")
        block = tk.Frame(stats, bg="white", padx=12, pady=6)
        block.grid(row=0, column=col, sticky="nsew", padx=(0, 6 if col < 2 else 0))
        label(block, text=name, color=muted, size=9, background="white").pack(side="left")
        label(block, value=value, bold=True, size=11, background="white").pack(side="left", padx=(8, 0))

    form = tk.Frame(main, bg=bg)
    form.pack(fill="x")
    form.columnconfigure(1, weight=1)
    label(form, text="节点配置").grid(row=0, column=0, sticky="w", padx=(0, 10))
    path_edit = ttk.Entry(form, textvariable=path)
    path_edit.grid(row=0, column=1, sticky="ew")

    def browse():
        chosen = filedialog.askopenfilename(parent=root, title="选择含节点的 Clash / Mihomo 配置",
                    filetypes=[("节点配置", "*.yaml *.yml *.json"), ("所有文件", "*.*")])
        if chosen:
            path.set(chosen)
    choose = ttk.Button(form, text="选择文件…", command=browse)
    choose.grid(row=0, column=2, padx=(7, 0))
    label(form, text="本地端口").grid(row=0, column=3, sticky="w", padx=(14, 6))
    port_edit = ttk.Entry(form, textvariable=port, width=9)
    port_edit.grid(row=0, column=4)

    def save_preferences(**changes):
        try:
            save_json(prefs_path, {**prefs, **changes})
        except OSError:
            messagebox.showerror("无法保存设置", "请检查当前用户对本机 RelayPilot 数据目录的写入权限。", parent=root)
            return False
        prefs.update(changes)
        return True

    def change_interval():
        seconds = interval.get()
        if seconds == prefs["latency_interval"]:
            return
        if not save_preferences(latency_interval=seconds):
            interval.set(prefs["latency_interval"])
            return
        auto_caption.set("自动")
        if connection is not None:
            connection.set_latency_interval(seconds)

    timing = tk.Frame(main, bg=bg)
    timing.pack(fill="x", pady=(8, 0))
    label(timing, text="自动择优间隔").pack(side="left", padx=(0, 12))
    for seconds in LATENCY_INTERVALS:
        button = ttk.Radiobutton(timing, style="Interval.TRadiobutton", variable=interval,
                                 value=seconds, command=change_interval)
        if seconds == AUTO_INTERVAL:
            button.configure(textvariable=auto_caption)
        else:
            button.configure(text="1 分钟" if seconds == 60 else f"{seconds} 秒")
        button.pack(side="left", padx=(0, 12))

    notebook = ttk.Notebook(main)
    notebook.pack(fill="both", expand=True, pady=(10, 0))

    def request_scan():
        if scan_request is not None and not stop.is_set():
            scan_request.set()

    nodes = NodeView(notebook, request_scan, scale)
    notebook.add(nodes, text="节点列表")
    usage_store = UsageHistory(UsageStore(DATA / "usage.sqlite3"))
    traffic = TrafficView(notebook, scale, usage_store)
    notebook.add(traffic, text="流量监控")
    history = ttk.Frame(notebook)
    notebook.add(history, text="连接记录")
    activity = tk.Listbox(history, height=3, bg="white", fg=ink, font=(font, 9),
                          highlightthickness=0, activestyle="none", borderwidth=0)
    scroll = ttk.Scrollbar(history, orient="vertical", command=activity.yview)
    activity.configure(yscrollcommand=scroll.set)
    scroll.pack(side="right", fill="y")
    activity.pack(fill="both", expand=True)

    def reset_nodes(message):
        if scan_request is not None:
            scan_request.clear()
        nodes.reset(message)

    def record(message):
        activity.insert(0, time.strftime("%H:%M:%S") + "   " + message)
        if activity.size() > 35:
            activity.delete(35, tk.END)

    def connect():
        nonlocal worker, connection, stop, scan_request, previous
        if worker:
            stop.set()
            reset_nodes("正在断开连接…")
            toggle.configure(text="正在断开…", state="disabled")
            return
        profile = Path(path.get().strip()).expanduser()
        try:
            number = int(port.get())
            if not 1 <= number <= 65535:
                raise ValueError()
        except ValueError:
            messagebox.showerror("端口无效", "请输入 1 至 65535 之间的端口。", parent=root)
            return
        if not profile.is_file():
            messagebox.showerror("找不到节点配置", "请选择包含节点的本地 Clash / Mihomo 配置文件。", parent=root)
            return
        try:
            core = default_core()
        except ProfileError as exc:
            messagebox.showerror("找不到内核", str(exc), parent=root)
            return
        if not save_preferences(profile=str(profile.resolve()), port=number, latency_interval=interval.get()):
            return
        previous = None
        current.set("正在读取配置…")
        latency.set("—")
        switches.set("0")
        detail.set("正在检测节点")
        stop = threading.Event()
        scan_request = threading.Event()
        reset_nodes("正在读取节点…")
        traffic.reset()
        connection = Connection(core, profile, number, entries.put, stop, scan_request=scan_request,
                                latency_interval=interval.get(), traffic_monitoring=True, usage_store=usage_store)
        worker = threading.Thread(target=connection.run, daemon=True, name="relay-session")
        for item in (path_edit, choose, port_edit):
            item.configure(state="disabled")
        toggle.configure(text="断开连接")
        worker.start()

    toggle = ttk.Button(top, text="连接并启用系统代理", style="Connect.TButton", command=connect)
    toggle.pack(side="right")

    def refresh():
        nonlocal previous, worker, connection, scan_request
        while True:
            try:
                status = entries.get_nowait()
            except queue.Empty:
                break
            if "nodes" in status:
                if worker and not stop.is_set():
                    nodes.show(status["nodes"], status["scan"])
                continue
            if "traffic" in status:
                if worker:
                    traffic.show(status["traffic"])
                continue
            title = status["state"]
            node = status.get("current")
            if interval.get() == AUTO_INTERVAL:
                seconds = status.get("adaptive_interval")
                auto_caption.set(f"自动（当前 {seconds} 秒）" if node and seconds else "自动")
            headline.set(title)
            current.set(node or "—")
            proxy.set("已启用" if status.get("system") else "未接管")
            latency.set(f"{status['latency']} ms" if status.get("latency") is not None else "—")
            if "eligible" in status:
                detail.set(f"{status['eligible']} 个候选节点  ·  127.0.0.1:{port.get()}")
            elif not status.get("done") and not stop.is_set():
                reset_nodes("等待内核就绪…")
                detail.set("等待内核就绪")
                traffic.pause("正在等待内核")
            if "switches" in status:
                switches.set(str(status["switches"]))
            if (title, node) != previous:
                event = status.get("reason") or title
                record(f"{event}　{node}" if node else event)
                previous = (title, node)
            if status.get("done"):
                worker = connection = None
                reset_nodes("连接后可检测全部节点")
                traffic.pause("本次连接已结束")
                scan_request = None
                detail.set("等待连接")
                for item in (path_edit, choose, port_edit):
                    item.configure(state="normal")
                toggle.configure(text="连接并启用系统代理", state="normal")
                if closing:
                    root.destroy()
                    return
        traffic.refresh_storage()
        root.after(120, refresh)

    def close_window():
        nonlocal closing
        if worker:
            closing = True
            stop.set()
            reset_nodes("正在断开连接…")
            toggle.configure(text="正在退出…", state="disabled")
        else:
            root.destroy()

    root.protocol("WM_DELETE_WINDOW", close_window)
    root.after(100, refresh)
    if auto_connect:
        root.after_idle(toggle.invoke)
    root.mainloop()


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--watch":
        watch_parent(sys.argv[2])
        return
    import tkinter.messagebox as dialogs
    try:
        with file_lock(DATA / "instance.lock", wait=False):
            try:
                ProxyLease().release(None)
            except Exception:
                dialogs.showerror("RelayPilot", "无法恢复上次的系统代理，请检查 Windows 代理设置及本机数据目录。")
                return
            desktop(auto_connect="--connect" in sys.argv[1:])
    except PermissionError:
        dialogs.showinfo("RelayPilot", "RelayPilot 已打开，或当前用户无法访问程序数据目录。")


if __name__ == "__main__":
    if os.name == "nt":
        import ctypes
        ctypes.windll.user32.SetProcessDPIAware()
    main()
