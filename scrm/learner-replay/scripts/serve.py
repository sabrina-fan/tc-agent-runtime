"""Serve the exported viewer and private conversation store on localhost."""
import argparse
import json
import io
import mimetypes
import os
import re
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlsplit
from urllib.request import Request, build_opener

import reviews
from media import DEFAULT_HOST, NoRedirect, fetch, safe_url, visible_media
from store import ID, ROOT, connect, dump, initialize

PORT = 12091
CSP = ("default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; "
       "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")


class ViewerServer(ThreadingHTTPServer):
    daemon_threads = True


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        self.route()

    def do_HEAD(self):
        self.route()

    def do_GET(self):
        self.route()

    def response_headers(self, status, content_type, size=None, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cache-Control", "no-store")
        if size is not None:
            self.send_header("Content-Length", str(size))
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()

    def reply(self, status, payload, extra=None):
        data = (payload if isinstance(payload, str) else dump(payload)).encode()
        self.response_headers(status, "application/json; charset=utf-8", len(data), extra)
        if self.command != "HEAD":
            self.wfile.write(data)

    def route(self):
        port = self.server.server_port
        if self.headers.get("Host", "") not in {f"127.0.0.1:{port}", f"localhost:{port}"}:
            return self.reply(421, {"error":"访问地址无效"})
        path = unquote(urlsplit(self.path).path)
        base = self.server.base_path
        if base and path == base:
            self.response_headers(308, "text/plain", 0, {"Location": base + "/"})
            return
        if base and not path.startswith(base + "/"):
            return self.reply(404, {"error":"页面不存在"})
        path = path[len(base):] if base else path
        entry_navigation = (self.server.public_origin and self.command == "GET" and path == "/"
                            and self.headers.get("Sec-Fetch-Mode") == "navigate")
        if self.headers.get("Sec-Fetch-Site") == "cross-site" and not entry_navigation:
            return self.reply(403, {"error":"仅允许本机同源页面访问"})
        try:
            review = re.fullmatch(r"/api/reviews/([a-zA-Z0-9_-]+)(/export)?", path)
            if review and ID.fullmatch(review[1]):
                with connect() as db:
                    exists = db.execute("SELECT 1 FROM replays WHERE conversation=%s", (review[1],)).fetchone()
                if exists:
                    return self.review_api(review[1], bool(review[2]))
                return self.reply(404, {"error":"会话不存在"})
            replay = re.fullmatch(r"/replays/([a-zA-Z0-9_-]+)\.json", path)
            if replay and ID.fullmatch(replay[1]):
                if self.command == "POST":
                    return self.reply(405, {"error":"该入口不支持写入"})
                with connect() as db:
                    row = db.execute("SELECT payload FROM replays WHERE conversation=%s", (replay[1],)).fetchone()
                return self.reply(200, row[0]) if row else self.reply(404, {"error":"回放不存在"})
            if path == "/lifecycle-runs.json":
                if self.command == "POST":
                    return self.reply(405, {"error":"该入口不支持写入"})
                with connect() as db:
                    counts = {row[0]: len(json.loads(row[1]).get("turns", []))
                              for row in db.execute("SELECT conversation,payload FROM replays")}
                return self.reply(200, {"counts": counts})
            if self.command == "POST":
                return self.reply(405, {"error":"该入口不支持写入"})
            if path.startswith("/api/"):
                return self.api(path)
            if path == "/legacy":
                self.response_headers(308, "text/plain", 0, {"Location": self.server.base_path + "/legacy/"})
                return
            if path.startswith("/legacy/"):
                return self.legacy(path.removeprefix("/legacy/"))
            target = (self.server.public / path.lstrip("/")).resolve()
            if not target.is_relative_to(self.server.public):
                return self.reply(404, {"error":"页面不存在"})
            if target.is_dir():
                target = target / "index.html"
            return self.file(target)
        except reviews.ReviewError as exc:
            return self.reply(exc.status, {"error": str(exc)})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as exc:
            self.log_error("%s while handling request", type(exc).__name__)
            return self.reply(503, {"error":"暂时无法读取档案，请重试"})

    def review_api(self, group, export):
        if export:
            if self.command == "POST":
                return self.reply(405, {"error":"导出仅支持读取"})
            data = reviews.export_reviews(group)
            self.response_headers(200, "text/csv; charset=utf-8", len(data), {
                "Content-Disposition": f'attachment; filename="teacher-reviews-{group}.csv"'})
            if self.command != "HEAD":
                self.wfile.write(data)
            return
        device = reviews.browser_key(self.headers.get("X-Review-Client"))
        if self.command != "POST":
            return self.reply(200, {"reviews": reviews.list_reviews(group, device)})
        expected_origin = self.server.public_origin or "http://" + self.headers.get("Host", "")
        if self.headers.get("Origin") != expected_origin:
            return self.reply(403, {"error":"仅允许从查看器页面提交评价"})
        if self.headers.get_content_type() != "application/json":
            return self.reply(415, {"error":"请提交 JSON 评价"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 16384:
                return self.reply(413, {"error":"评价过长或为空"})
            data = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeError):
            return self.reply(400, {"error":"评价格式无效"})
        saved = reviews.save_review(group, device, data)
        return self.reply(200, {"review": saved})

    def api(self, path):
        if path not in {"/api/health", "/api/conversations"}:
            media = re.fullmatch(r"/api/conversations/([^/]+)/media/(m-[0-9a-f]{24})", path)
            if media and ID.fullmatch(media[1]):
                return self.media(media[1], media[2])
            match = re.fullmatch(r"/api/conversations/([^/]+)(/export)?", path)
            if not match or not ID.fullmatch(match[1]):
                return self.reply(404, {"error":"会话不存在"})
            with connect() as db:
                row = db.execute("SELECT payload FROM conversations WHERE id=%s", (match[1],)).fetchone()
                indexed = self.media_index(db, match[1]) if row else []
            if not row:
                return self.reply(404, {"error":"会话不存在"})
            payload = json.loads(row[0])
            visible = visible_media(payload)
            payload["availableMedia"] = [id for id,kind,_,_ in indexed if visible.get(id)==kind]
            headers = {"Content-Disposition": f'attachment; filename="{match[1]}.json"'} if match[2] else None
            return self.reply(200, payload, headers)

        with connect() as db:
            if path == "/api/health":
                counts = dict(db.execute("SELECT stage, COUNT(*) FROM conversations GROUP BY stage"))
                return self.reply(200, {"ok":True, "counts":counts})
            rows = db.execute("SELECT summary FROM conversations ORDER BY stage,id")
            return self.reply(200, {"conversations": [json.loads(row[0]) for row in rows],
                                    "legacyAvailable": self.server.legacy is not None})

    @staticmethod
    def media_index(db, conversation, message=None):
        query = "SELECT message_id,kind,url,md5 FROM archive_media WHERE conversation_id=%s"
        params = [conversation]
        if message:
            query += " AND message_id=%s"
            params.append(message)
        return db.execute(query, params).fetchall()

    def media(self, conversation, message):
        with connect() as db:
            row = db.execute("SELECT payload FROM conversations WHERE id=%s", (conversation,)).fetchone()
            indexed = self.media_index(db, conversation, message) if row else []
        if not indexed:
            return self.reply(404, {"error":"该消息没有可展开的媒体原件"})
        _,kind,url,digest = indexed[0]
        if visible_media(json.loads(row[0])).get(message) != kind:
            return self.reply(404, {"error":"该消息没有可展开的媒体原件"})
        if kind == "video":
            return self.video(url)
        try:
            path, mime = fetch(url, digest, kind, self.server.media_cache, self.server.media_host)
        except (URLError, TimeoutError, ValueError, subprocess.TimeoutExpired):
            return self.reply(502, {"error":"媒体原件暂时无法读取"})
        return self.file(path, mime)

    def video(self, url):
        if not safe_url(url, self.server.media_host):
            return self.reply(502, {"error":"视频来源不可用"})
        headers = {}
        requested = self.headers.get("Range")
        if requested:
            if not re.fullmatch(r"bytes=(?:\d+-\d*|-\d+)", requested):
                return self.reply(416, {"error":"视频范围无效"})
            headers["Range"] = requested
        try:
            stream = build_opener(NoRedirect).open(Request(url, method=self.command, headers=headers), timeout=20)
        except HTTPError as exc:
            return self.reply(416 if exc.code == 416 else 502, {"error":"视频暂时无法读取"})
        except (URLError, TimeoutError):
            return self.reply(502, {"error":"视频暂时无法读取"})
        with stream:
            extra = {k:stream.headers[k] for k in ("Content-Range", "Accept-Ranges") if k in stream.headers}
            self.response_headers(stream.status, "video/mp4", stream.headers.get("Content-Length"), extra)
            if self.command == "GET":
                while chunk := stream.read(128 * 1024):
                    self.wfile.write(chunk)

    def legacy(self, path):
        root = self.server.legacy
        if not root:
            return self.reply(404, {"error":"旧版档案未配置"})
        parts = Path(path or "index.html").parts
        if not parts or parts[0] in {".","..","/"} or ".." in parts:
            return self.reply(404, {"error":"文件不存在"})
        # The original viewer links its HTML and media folders from its public directory.
        allowed = root / parts[0]
        if not allowed.exists():
            return self.reply(404, {"error":"文件不存在"})
        destination = allowed.resolve()
        target = destination.joinpath(*parts[1:]).resolve()
        if not target.is_relative_to(destination):
            return self.reply(404, {"error":"文件不存在"})
        return self.file(target)

    def file(self, target, content_type=None):
        if not target.is_file():
            return self.reply(404, {"error":"文件不存在"})
        content_type = content_type or mimetypes.guess_type(target)[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type == "application/javascript":
            content_type += "; charset=utf-8"
        transformed = None
        if target.suffix in {".html", ".js", ".css"}:
            transformed = target.read_bytes().replace(b"__REPLAY_BASE_PATH__", self.server.base_path.encode())
        size = len(transformed) if transformed is not None else target.stat().st_size
        start, end, status = 0, size - 1, 200
        extra = {"Accept-Ranges":"bytes"}
        requested = self.headers.get("Range")
        if requested:
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", requested)
            if match and (match[1] or match[2]):
                if match[1]:
                    start = int(match[1])
                    end = min(end, int(match[2])) if match[2] else end
                else:
                    start = max(0, size - int(match[2]))
                if 0 <= start <= end:
                    extra["Content-Range"] = f"bytes {start}-{end}/{size}"
                    status = 206
            if status == 200:
                self.response_headers(416, content_type, 0, {"Content-Range": f"bytes */{size}"})
                return
        length = end - start + 1
        self.response_headers(status, content_type, length, extra)
        if self.command != "HEAD":
            with (io.BytesIO(transformed) if transformed is not None else target.open("rb")) as stream:
                stream.seek(start)
                while length:
                    chunk = stream.read(min(length, 256 * 1024))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    length -= len(chunk)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--base-path", default=os.environ.get("BASE_PATH", "/replay"))
    parser.add_argument("--public-dir", type=Path, default=ROOT / "web/out")
    parser.add_argument("--legacy", type=Path)
    parser.add_argument("--media-host", default=DEFAULT_HOST)
    parser.add_argument("--media-cache", type=Path)
    parser.add_argument("--public-origin", help="对外发布时允许提交评价的 HTTPS 来源")
    args = parser.parse_args()
    if args.public_origin and not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?", args.public_origin):
        parser.error("对外来源必须是无路径的 HTTPS 地址")
    if args.base_path and not re.fullmatch(r"(?:/[a-zA-Z0-9_-]+)+", args.base_path):
        parser.error("BASE_PATH 必须为空或不带尾斜杠的路径前缀")
    try:
        initialize()
        reviews.initialize()
    except Exception:
        parser.error("PostgreSQL 初始化失败，请检查本机数据库及驱动配置")
    with ViewerServer(("127.0.0.1", args.port), Handler) as server:
        server.public_origin = args.public_origin
        server.base_path = args.base_path
        server.media_host = args.media_host
        server.media_cache = args.media_cache or ROOT / "state/media-cache"
        server.public = args.public_dir.resolve()
        if not (server.public / "index.html").is_file():
            parser.error("查看器静态资源不存在")
        server.legacy = args.legacy.resolve() if args.legacy else None
        print(f"http://127.0.0.1:{server.server_port}{server.base_path}/", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
