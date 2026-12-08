#!/usr/bin/env python3
"""SnapGrab Helper: an optional native-messaging host that lets SnapGrab hand a page URL
to a locally installed yt-dlp (and ffmpeg), so video and audio can be saved from the
~1,800 sites yt-dlp supports.

The browser starts this script and talks to it over stdin/stdout (4-byte little-endian
length + UTF-8 JSON). One process serves one connection; it exits when the browser
disconnects, stopping any download still running.

Messages from the extension:
  {"type": "hello"}
  {"type": "download", "id": 1, "url": "https://...", "audioOnly": false,
   "audioFormat": "m4a"|"mp3", "maxHeight": 1080, "folder": ["SnapGrab", "Videos"],
   "cookies": [{"domain", "path", "secure", "expires", "name", "value"}, ...],   (optional)
   "referer": "https://page/", "title": "Name for the file"}                     (optional)
  {"type": "cancel", "id": 1}

Replies: {"type": "hello", ...}, {"type": "progress", "id", ...}, {"type": "done", "id", "ok", ...}

The extension can only choose from these fields: it never passes raw command-line
arguments, and files always land inside the Downloads folder.
"""
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

VERSION = "1.0.0"
HERE = Path(__file__).resolve().parent
CONFIG_PATH = Path(os.environ.get("SNAPGRAB_HELPER_CONFIG") or HERE / "helper_config.json")
LOG_PATH = HERE / "helper_log.txt"
MAX_LOG = 256 * 1024

_out_lock = threading.Lock()
_jobs = {}  # id -> subprocess.Popen
_jobs_lock = threading.Lock()


# ---------------------------------------------------------------- messaging

def send(obj):
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    with _out_lock:
        sys.stdout.buffer.write(struct.pack("<I", len(data)))
        sys.stdout.buffer.write(data)
        sys.stdout.buffer.flush()


def read_message():
    head = sys.stdin.buffer.read(4)
    if len(head) < 4:
        return None
    size = struct.unpack("<I", head)[0]
    if size > 1024 * 1024:
        return None
    body = sys.stdin.buffer.read(size)
    if len(body) < size:
        return None
    return json.loads(body.decode("utf-8"))


def log(text):
    try:
        if LOG_PATH.exists() and LOG_PATH.stat().st_size > MAX_LOG:
            LOG_PATH.unlink()
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(text.rstrip() + "\n")
    except OSError:
        pass


# ---------------------------------------------------------------- configuration

def load_config():
    try:
        with open(CONFIG_PATH, encoding="utf-8") as f:
            cfg = json.load(f)
        return cfg if isinstance(cfg, dict) else {}
    except (OSError, ValueError):
        return {}


def windows_downloads_dir():
    """The user's real Downloads folder (it can be moved), via SHGetKnownFolderPath."""
    try:
        import ctypes
        from ctypes import wintypes
        import uuid

        class GUID(ctypes.Structure):
            _fields_ = [("Data1", wintypes.DWORD), ("Data2", wintypes.WORD),
                        ("Data3", wintypes.WORD), ("Data4", ctypes.c_ubyte * 8)]

        u = uuid.UUID("{374DE290-123F-4565-9164-39C4925E467B}")  # FOLDERID_Downloads
        guid = GUID(u.fields[0], u.fields[1], u.fields[2], (ctypes.c_ubyte * 8)(*u.bytes[8:]))
        out = ctypes.c_wchar_p()
        if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(guid), 0, None, ctypes.byref(out)) == 0:
            path = out.value
            ctypes.windll.ole32.CoTaskMemFree(out)
            return Path(path)
    except Exception:
        pass
    return None


def downloads_dir(cfg):
    if cfg.get("downloads"):
        return Path(os.path.expandvars(os.path.expanduser(cfg["downloads"])))
    if os.name == "nt":
        d = windows_downloads_dir()
        if d:
            return d
    xdg = os.environ.get("XDG_DOWNLOAD_DIR")
    if xdg:
        return Path(os.path.expanduser(xdg))
    return Path.home() / "Downloads"


def which_fresh(name):
    """shutil.which, then again with PATH re-read from the registry (Windows).

    The browser passes its own environment to the helper, so a browser started before
    yt-dlp/ffmpeg were installed still has the old PATH.
    """
    exe = shutil.which(name)
    if exe or os.name != "nt":
        return exe
    try:
        import winreg
        parts = []
        for root, key in ((winreg.HKEY_LOCAL_MACHINE,
                           r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment"),
                          (winreg.HKEY_CURRENT_USER, "Environment")):
            try:
                with winreg.OpenKey(root, key) as k:
                    parts.append(os.path.expandvars(winreg.QueryValueEx(k, "Path")[0]))
            except OSError:
                pass
        return shutil.which(name, path=os.pathsep.join(parts)) if parts else None
    except Exception:
        return None


def find_ytdlp(cfg):
    """Command (list) that runs yt-dlp, or None."""
    custom = cfg.get("ytdlp")
    if isinstance(custom, list) and custom:
        return [str(x) for x in custom]
    if isinstance(custom, str) and custom:
        if custom.lower().endswith(".py"):
            return [sys.executable, custom]
        return [custom]
    exe = which_fresh("yt-dlp")
    if exe:
        return [exe]
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA", "")
        for p in (Path(local) / "Microsoft" / "WinGet" / "Links" / "yt-dlp.exe",
                  Path.home() / "scoop" / "shims" / "yt-dlp.exe"):
            if p.is_file():
                return [str(p)]
    try:
        import importlib.util
        if importlib.util.find_spec("yt_dlp"):
            return [sys.executable, "-m", "yt_dlp"]
    except Exception:
        pass
    return None


def find_ffmpeg(cfg):
    custom = cfg.get("ffmpeg")
    if custom and Path(custom).exists():
        return str(custom)
    exe = which_fresh("ffmpeg")
    if exe:
        return exe
    if os.name == "nt":
        local = os.environ.get("LOCALAPPDATA", "")
        p = Path(local) / "Microsoft" / "WinGet" / "Links" / "ffmpeg.exe"
        if p.is_file():
            return str(p)
    return None


def ytdlp_version(cmd):
    try:
        r = subprocess.run(cmd + ["--version"], capture_output=True, timeout=60,
                           creationflags=NO_WINDOW, stdin=subprocess.DEVNULL)
        v = r.stdout.decode("utf-8", "replace").strip().splitlines()
        return v[-1] if r.returncode == 0 and v else None
    except (OSError, subprocess.SubprocessError):
        return None


NO_WINDOW = 0x08000000 if os.name == "nt" else 0  # CREATE_NO_WINDOW: no console flashes


# ---------------------------------------------------------------- validation

URL_RE = re.compile(r"^https?://[^\s/$.?#][^\s]*$", re.I)
BAD_SEGMENT = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def safe_folder(base, parts):
    if not isinstance(parts, list) or len(parts) > 6:
        raise ValueError("bad folder")
    clean = []
    for p in parts:
        p = BAD_SEGMENT.sub("_", str(p)).strip().strip(".")[:80]
        if p and p not in (".", ".."):
            clean.append(p)
    target = (base.joinpath(*clean) if clean else base / "SnapGrab").resolve()
    base_r = base.resolve()
    if target != base_r and base_r not in target.parents:
        raise ValueError("folder outside Downloads")
    return target


# ---------------------------------------------------------------- jobs

PROG = "SGP "
FILE = "SGF "
TITLE = "SGT "


def write_cookie_file(cookies):
    """Netscape cookies.txt for yt-dlp in a private temp file; the caller deletes it."""
    if not isinstance(cookies, list) or not cookies:
        return None
    lines = ["# Netscape HTTP Cookie File"]
    for c in cookies[:500]:
        if not isinstance(c, dict):
            continue
        fields = [str(c.get(k, "")) for k in ("domain", "path", "name", "value")]
        if any(ch in f for f in fields for ch in "\t\r\n") or not fields[0] or not fields[2]:
            continue
        domain, path, name, value = fields
        lines.append("\t".join([
            domain, "TRUE" if domain.startswith(".") else "FALSE", path or "/",
            "TRUE" if c.get("secure") else "FALSE", str(int(c.get("expires") or 0)), name, value]))
    if len(lines) == 1:
        return None
    fd, path = tempfile.mkstemp(prefix="snapgrab-cookies-", suffix=".txt")  # readable by this user only
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    return path


def build_command(ytdlp, ffmpeg, msg, out_dir, cookie_file=None):
    height = max(144, min(4320, int(msg.get("maxHeight") or 1080)))
    audio = bool(msg.get("audioOnly"))
    fmt = msg.get("audioFormat") if msg.get("audioFormat") in ("m4a", "mp3") else "m4a"

    # A title from the extension (used for bare stream URLs) is literal text in the template.
    title = BAD_SEGMENT.sub("_", str(msg.get("title") or "")).strip().strip(".")[:150]
    template = (title.replace("%", "%%") + ".%(ext)s") if title else "%(title).150B [%(id)s].%(ext)s"

    cmd = ytdlp + [
        "--ignore-config", "--no-playlist", "--no-mtime", "--newline", "--progress",
        "--no-simulate", "--encoding", "utf-8", "--no-color",
        "-P", str(out_dir), "-o", template,
        "--progress-template",
        "download:" + PROG + "%(progress.status)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|"
                             "%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s",
        "--progress-template", "postprocess:" + PROG + "post|%(progress.postprocessor)s",
        "--print", "video:" + TITLE + "%(title)s",
        "--print", "after_move:" + FILE + "%(filepath)s",
    ]
    if os.name == "nt":
        cmd.append("--windows-filenames")
    if cookie_file:
        cmd += ["--cookies", cookie_file]
    referer = str(msg.get("referer") or "")
    if referer and URL_RE.match(referer):
        cmd += ["--referer", referer]
    if ffmpeg:
        cmd += ["--ffmpeg-location", ffmpeg, "--embed-metadata"]
    if audio:
        if ffmpeg:
            cmd += ["-f", "ba/b", "-x", "--audio-format", fmt]
            if fmt == "mp3":
                cmd += ["--audio-quality", "0"]
        else:  # no converter: take an audio-only file as the site provides it
            cmd += ["-f", "ba[ext=m4a]/ba[ext=mp3]/ba"]
    elif ffmpeg:
        cmd += ["-f", "bv*+ba/b", "-S", f"res:{height},ext:mp4:m4a,vcodec:h264,acodec:aac",
                "--merge-output-format", "mp4"]
    else:  # no ffmpeg: only formats that already contain video and audio
        cmd += ["-f", f"b[height<={height}][ext=mp4]/b[height<={height}]/b"]
    cmd += ["--", msg["url"]]
    return cmd


def num(s):
    try:
        return float(s)
    except (TypeError, ValueError):
        return None


def run_job(msg, cfg):
    job_id = msg.get("id")
    try:
        url = str(msg.get("url") or "")
        if not URL_RE.match(url):
            raise ValueError("Only http(s) page links can be sent to yt-dlp.")
        ytdlp = find_ytdlp(cfg)
        if not ytdlp:
            raise ValueError("yt-dlp is not installed. Install it (winget install yt-dlp.yt-dlp) and try again.")
        ffmpeg = find_ffmpeg(cfg)
        base = downloads_dir(cfg)
        out_dir = safe_folder(base, msg.get("folder") or [])
        out_dir.mkdir(parents=True, exist_ok=True)
        cookie_file = write_cookie_file(msg.get("cookies"))
        cmd = build_command(ytdlp, ffmpeg, msg, out_dir, cookie_file)
    except Exception as e:
        send({"type": "done", "id": job_id, "ok": False, "error": str(e)})
        return
    try:
        run_process(job_id, cmd, out_dir, cfg)
    finally:
        if cookie_file:
            try:
                os.unlink(cookie_file)
            except OSError:
                pass


def run_process(job_id, cmd, out_dir, cfg):
    log("run: " + " ".join(cmd))
    env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUTF8="1")
    try:
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, stdin=subprocess.DEVNULL,
                                cwd=str(out_dir), env=env, creationflags=NO_WINDOW)
    except OSError as e:
        send({"type": "done", "id": job_id, "ok": False, "error": f"Could not start yt-dlp: {e}"})
        return
    with _jobs_lock:
        _jobs[job_id] = proc

    errors = []

    def read_err():
        for raw in proc.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            if line.startswith(PROG + "post|"):  # post-processing progress arrives on stderr
                send({"type": "progress", "id": job_id, "phase": "post", "step": line[len(PROG) + 5:]})
                continue
            if line:
                log("yt-dlp: " + line)
            if line.startswith("ERROR:"):
                errors.append(line[6:].strip())
    t_err = threading.Thread(target=read_err, daemon=True)
    t_err.start()

    files, title, part = [], None, 0
    last_total = None
    transferred = False  # yt-dlp reports "finished" without "downloading" for files that already exist
    for raw in proc.stdout:
        line = raw.decode("utf-8", "replace").rstrip("\r\n")
        if line.startswith(PROG):
            f = line[len(PROG):].split("|")
            if f[0] == "post":
                send({"type": "progress", "id": job_id, "phase": "post", "step": f[1] if len(f) > 1 else ""})
                continue
            done_b = num(f[1]) if len(f) > 1 else None
            total = (num(f[2]) or num(f[3])) if len(f) > 3 else None
            if total and last_total and total != last_total and done_b is not None and done_b < total * 0.05:
                part += 1  # yt-dlp moved on to the next stream (e.g. video, then audio)
            if total:
                last_total = total
            if f[0] == "downloading":
                transferred = True
            send({"type": "progress", "id": job_id, "phase": "download", "part": part, "status": f[0],
                  "done": done_b, "total": total,
                  "speed": num(f[4]) if len(f) > 4 else None, "eta": num(f[5]) if len(f) > 5 else None,
                  "title": title})
        elif line.startswith(TITLE):
            title = line[len(TITLE):]
            send({"type": "progress", "id": job_id, "phase": "start", "title": title})
        elif line.startswith(FILE):
            files.append(line[len(FILE):])
    proc.wait()
    t_err.join(timeout=5)
    with _jobs_lock:
        cancelled = _jobs.pop(job_id, None) is None

    if cancelled:
        send({"type": "done", "id": job_id, "ok": False, "error": "Cancelled."})
    elif proc.returncode == 0 and files:
        base = downloads_dir(cfg).resolve()
        rel = []
        for p in files:
            try:
                rel.append(str(Path(p).resolve().relative_to(base)).replace("\\", "/"))
            except ValueError:
                rel.append(p)
        send({"type": "done", "id": job_id, "ok": True, "title": title, "files": rel, "existing": not transferred})
    else:
        err = errors[-1] if errors else f"yt-dlp exited with code {proc.returncode}."
        send({"type": "done", "id": job_id, "ok": False, "error": err})


def cancel(job_id):
    with _jobs_lock:
        proc = _jobs.pop(job_id, None)
    if proc and proc.poll() is None:
        proc.kill()


def main():
    cfg = load_config()
    threads = []
    while True:
        try:
            msg = read_message()
        except (ValueError, OSError):
            msg = None
        if msg is None:
            break
        kind = msg.get("type") if isinstance(msg, dict) else None
        if kind == "hello":
            cfg = load_config()
            ytdlp = find_ytdlp(cfg)
            send({"type": "hello", "ok": True, "version": VERSION,
                  "ytdlp": ({"version": ytdlp_version(ytdlp)} if ytdlp else None),
                  "ffmpeg": bool(find_ffmpeg(cfg)),
                  "downloads": str(downloads_dir(cfg))})
        elif kind == "download":
            t = threading.Thread(target=run_job, args=(msg, cfg), daemon=True)
            t.start()
            threads.append(t)
        elif kind == "cancel":
            cancel(msg.get("id"))
    # Browser disconnected: stop anything still running.
    with _jobs_lock:
        ids = list(_jobs)
    for i in ids:
        cancel(i)


if __name__ == "__main__":
    main()
