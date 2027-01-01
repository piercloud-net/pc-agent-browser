// The names a window manager would have made on the browser's own screen.

import { connect } from "node:net";

const WINDOW_NAMES = ["WM_STATE", "_NET_WM_WINDOW_TYPE", "_NET_WM_WINDOW_TYPE_NORMAL"];

/** Make those names on `display` (":<n>"). When a page is filmed, Chrome lists the windows and asks for these names
 * only if they exist. A screen without a window manager has none of them: Chrome then uses the answer, atom 0, and the
 * X server's error ends the whole browser. A name lives as long as the server.
 *
 * It always answers: `problem` says why a name may be missing, and `letGo` closes the connection. The caller keeps it
 * until the browser is up, also after a problem: this server ends with its last client. */
export function nameWindows(display, cookie, ms = 2000) {
  return new Promise((answer) => {
    const socket = connect(`/tmp/.X11-unix/X${display.slice(1)}`);
    const end = (error) => {
      clearTimeout(timer);
      answer({ letGo: () => socket.destroy(), problem: error?.message });
    };
    const timer = setTimeout(() => end(new Error("the X server did not answer")), ms);
    const padded = (length) => (length + 3) & ~3;
    const scheme = "MIT-MAGIC-COOKIE-1";
    const hello = Buffer.alloc(12 + padded(scheme.length) + padded(cookie.length));
    hello[0] = 0x6c; // little endian
    hello.writeUInt16LE(11, 2);
    hello.writeUInt16LE(scheme.length, 6);
    hello.writeUInt16LE(cookie.length, 8);
    hello.write(scheme, 12, "latin1");
    cookie.copy(hello, 12 + padded(scheme.length));
    const asks = WINDOW_NAMES.map((name) => {
      const ask = Buffer.alloc(8 + padded(name.length));
      ask[0] = 16; // InternAtom, and make it when it is not there
      ask.writeUInt16LE(ask.length / 4, 2);
      ask.writeUInt16LE(name.length, 4);
      ask.write(name, 8, "latin1");
      return ask;
    });
    let seen = Buffer.alloc(0);
    let greeted = false;
    let left = asks.length;
    socket.on("connect", () => socket.write(hello));
    socket.on("error", end);
    socket.on("close", () => end(new Error("the X server closed the connection")));
    socket.on("data", (chunk) => {
      if (left === 0) return;
      seen = Buffer.concat([seen, chunk]);
      if (!greeted) {
        if (seen.length < 8) return;
        if (seen[0] !== 1) return end(new Error("the X server refused the connection"));
        const length = 8 + 4 * seen.readUInt16LE(6);
        if (seen.length < length) return;
        seen = seen.subarray(length);
        greeted = true;
        socket.write(Buffer.concat(asks));
      }
      while (left > 0 && seen.length >= 32) {
        if (seen[0] !== 1) return end(new Error("the X server refused a name"));
        seen = seen.subarray(32);
        left -= 1;
      }
      if (left > 0) return;
      end();
    });
  });
}
