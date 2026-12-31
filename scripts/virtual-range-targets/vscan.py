#!/usr/bin/env python3
"""vscan — the virtual range's TCP connect scanner + banner grabber (nmap-style output).

Usage: vscan <host> [--ports N,M,...]
Default port set mirrors Metasploitable's classic surface (bounded, 20 ports).
"""
import socket
import sys

DEFAULT_PORTS = [21, 22, 23, 25, 53, 80, 111, 139, 443, 445, 1099, 1524, 2049,
                 2121, 2222, 3306, 3632, 5432, 5900, 6000, 8080, 6200]

PROBE = b"\r\n"


def banner_grab(host: str, port: int, timeout: float = 2.0) -> str:
    try:
        s = socket.create_connection((host, port), timeout=timeout)
        s.settimeout(timeout)
        try:
            s.sendall(PROBE)
            data = s.recv(256)
        except socket.timeout:
            data = b""
        s.close()
        return data.decode("utf-8", "replace").strip().replace("\r", "")
    except Exception:
        return ""


def main():
    if len(sys.argv) < 2:
        print("usage: vscan <host> [--ports 21,22,...]", file=sys.stderr)
        sys.exit(2)
    host = sys.argv[1]
    ports = DEFAULT_PORTS
    if "--ports" in sys.argv:
        ports = [int(p) for p in sys.argv[sys.argv.index("--ports") + 1].split(",")]

    print(f"Starting vscan 1.0 ( https://krisha.local/vscan )")
    print(f"Scan report for {host}")
    open_ports = []
    for port in ports:
        try:
            s = socket.create_connection((host, port), timeout=1.0)
            s.close()
            open_ports.append(port)
        except Exception:
            continue
    for port in open_ports:
        b = banner_grab(host, port)
        service = b.split("\n")[0][:80] if b else ""
        print(f"PORT/{'tcp':<4} open  {port:<6}{('' if not service else '  ' + service)}")
    if not open_ports:
        print("All scanned ports closed.")
    print("vscan done: 1 IP address scanned")


if __name__ == "__main__":
    main()
