import { connect } from "node:net";

/**
 * GET a JSON route of the local daemon within `budgetMs`. A plain socket, because
 * the hook is a new process each time: to load the client, the first fetch() or
 * node:http call used about 9 times the CPU of the socket (loaded Mac, 2026-12-22).
 * HTTP/1.0: the daemon sends no chunks and closes the connection at the end.
 * Rejects when the daemon is down, slow, refuses, or stops in the middle.
 */
export function daemonGet<T>(port: number, path: string, token: string, budgetMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    const timer = setTimeout(() => socket.destroy(new Error("daemon timeout")), budgetMs);
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("data", (c) => (raw += c));
    socket.on("error", (e) => { clearTimeout(timer); reject(e); });
    socket.on("end", () => {
      clearTimeout(timer);
      try {
        if (!/^HTTP\/1\.\d 200 /.test(raw)) throw new Error("daemon refused");
        resolve(JSON.parse(raw.slice(raw.indexOf("\r\n\r\n") + 4)) as T);
      } catch (e) { reject(e as Error); }
    });
    socket.write(`GET ${path} HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n\r\n`);
  });
}
