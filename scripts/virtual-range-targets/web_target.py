#!/usr/bin/env python3
"""Virtual range target: HTTP service on :8080 with an admin panel + /debug page."""
import http.server
import socketserver

PORT = 8080

ADMIN_PAGE = b"""<!doctype html>
<html><head><title>RangeCorp Admin Panel v1.0</title></head>
<body><h1>RangeCorp Admin Panel</h1>
<p>Server: RangeCorp-Web/1.0 (Apache 2.2.22 compatible)</p>
<p>Management interface - authorized personnel only</p>
<!-- debug: /debug endpoint exposes build info -->
</body></html>"""

DEBUG_PAGE = b"""<!doctype html>
<html><body><h1>Debug</h1>
<pre>build: 2023.11-alpha
server: RangeCorp-Web/1.0
backend: PHP/5.2.4
</pre></body></html>"""


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/debug"):
            body = DEBUG_PAGE
        elif self.path.startswith("/admin"):
            body = ADMIN_PAGE
        else:
            body = b"<html><body><h1>RangeCorp</h1><p>It works.</p></body></html>"
        self.send_response(200)
        self.send_header("Server", "RangeCorp-Web/1.0")
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        print(f"[web] {self.address_string()} {fmt % args}", flush=True)


class ThreadedServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


if __name__ == "__main__":
    server = ThreadedServer(("0.0.0.0", PORT), Handler)
    print(f"[web] admin panel on :{PORT}", flush=True)
    server.serve_forever()
