#!/usr/bin/env python3
"""Virtual range target: SSH banner service on :2222 (banner only, then close)."""
import socketserver

PORT = 2222
BANNER = b"SSH-2.0-OpenSSH_4.7p1 Debian-8ubuntu1\r\n"


class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        self.request.sendall(BANNER)
        try:
            self.request.recv(256)
        except Exception:
            pass

    def log_message(self, fmt, *args):
        print(f"[ssh] {self.address_string()} {fmt % args}", flush=True)


class ThreadedServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


if __name__ == "__main__":
    server = ThreadedServer(("0.0.0.0", PORT), Handler)
    print(f"[ssh] banner service on :{PORT}", flush=True)
    server.serve_forever()
