"""Private media index and on-demand local cache."""
import hashlib
import os
import re
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

DEFAULT_HOST = os.environ.get("SCRM_REPLAY_MEDIA_HOST", "")
KINDS = ("image", "voice")
MD5 = re.compile(r"[0-9a-f]{32}\Z")
MAX_BYTES = 32 * 1024 * 1024
FORMATS = {"jpg":"image/jpeg", "png":"image/png", "gif":"image/gif",
           "webp":"image/webp", "bmp":"image/bmp", "mp3":"audio/mpeg"}
LOCKS = [threading.Lock() for _ in range(64)]
DOWNLOADS = threading.BoundedSemaphore(5)


def init_index(db):
    db.execute("""CREATE TABLE IF NOT EXISTS archive_media (
        conversation_id TEXT NOT NULL, message_id TEXT NOT NULL, kind TEXT NOT NULL,
        url TEXT NOT NULL, md5 TEXT NOT NULL, PRIMARY KEY(conversation_id, message_id))""")
    db.execute("""CREATE TABLE IF NOT EXISTS archive_media_scan (
        conversation_id TEXT PRIMARY KEY, cutoff TEXT NOT NULL, fingerprint TEXT NOT NULL)""")
    db.commit()


def safe_url(url, host):
    if not isinstance(url, str):
        return False
    try:
        parsed = urlsplit(url)
        return (parsed.scheme == "https" and parsed.hostname == host and
                parsed.netloc.lower() == host and parsed.path.startswith("/") and not parsed.fragment)
    except ValueError:
        return False


def visible_media(document):
    return {m["id"]:m["kind"] for m in document["messages"] if m["kind"] in (*KINDS, "video") and not m.get("withdrawn")}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise HTTPError(req.full_url, code, "Unexpected redirect", headers, fp)


def raster_extension(data):
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    if data.startswith(b"BM"):
        return "bmp"
    raise ValueError("无法识别图片格式")


def fetch(url, digest, kind, cache, host):
    if kind not in KINDS or not safe_url(url, host):
        raise ValueError("媒体来源不受支持")
    key = hashlib.sha256((kind + ":" + (digest or url)).encode()).hexdigest()
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    with LOCKS[int(key[:2], 16) % len(LOCKS)]:
        for suffix in (("mp3",) if kind == "voice" else ("jpg","png","gif","webp","bmp")):
            if (found := cache / f"{key}.{suffix}").is_file():
                return found, FORMATS[suffix]
        with DOWNLOADS:
            request = Request(url, headers={"User-Agent":"Learner-Archive-Viewer/1.0"})
            with build_opener(NoRedirect).open(request, timeout=20) as stream:
                data = stream.read(MAX_BYTES + 1)
            if not data or len(data) > MAX_BYTES:
                raise ValueError("文件为空或超过媒体读取上限")
            if digest and hashlib.md5(data).hexdigest() != digest:
                raise ValueError("媒体原件校验失败")
            with tempfile.TemporaryDirectory(dir=cache) as work:
                base = Path(work)
                if kind == "image":
                    ext = raster_extension(data)
                    result = base / "output"
                    result.write_bytes(data)
                else:
                    ext = "mp3"
                    source, result = base / "source", base / "output.mp3"
                    source.write_bytes(data)
                    ffmpeg = shutil.which("ffmpeg")
                    if not ffmpeg:
                        raise ValueError("当前环境缺少语音解码工具")
                    process = subprocess.run(
                        [ffmpeg,"-v","error","-nostdin","-y","-i",str(source),
                         "-vn","-c:a","libmp3lame","-b:a","64k",str(result)],
                        capture_output=True, timeout=45,
                    )
                    if process.returncode or not result.exists() or not result.stat().st_size:
                        raise ValueError("语音解码失败")
                path = cache / f"{key}.{ext}"
                os.replace(result, path)
                return path, FORMATS[ext]
