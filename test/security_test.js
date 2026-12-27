"use strict";

const assert = require("assert");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const stream = require("stream");
const debug = require("debug");
const Ftp = require("../");

function createMockFtpServer(handlers) {
  const state = {
    commands: [],
    passiveServers: [],
    passiveSocket: null,
    activePassiveServer: null,
    uploaded: null,
    controlSockets: []
  };

  const server = net.createServer(control => {
    state.controlSockets.push(control);
    control.on("error", () => {});
    control.write("220 Mock FTP ready\r\n");

    let buf = "";
    control.on("data", chunk => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\r\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        state.commands.push(line);

        const parts = line.split(" ");
        const cmd = parts.shift().toUpperCase();
        const arg = parts.join(" ");

        if (handlers && handlers[cmd]) {
          handlers[cmd]({ control, arg, line, state });
          continue;
        }

        if (cmd === "USER") {
          control.write("331 Password required\r\n");
        } else if (cmd === "PASS") {
          if (arg === "badpass") {
            control.write("530 Login incorrect\r\n");
          } else {
            control.write("230 User logged in\r\n");
          }
        } else if (cmd === "FEAT") {
          control.write("211-Features:\r\n UTF8\r\n211 End\r\n");
        } else if (cmd === "SYST") {
          control.write("215 UNIX Type: L8\r\n");
        } else if (cmd === "TYPE") {
          control.write("200 Type set\r\n");
        } else if (cmd === "PWD") {
          control.write('257 "/"\r\n');
        } else if (cmd === "PASV") {
          const ps = net.createServer(psock => {
            psock.on("error", () => {});
            state.passiveSocket = psock;
          });
          ps.on("error", () => {});
          state.passiveServers.push(ps);
          ps.listen(0, "127.0.0.1", () => {
            state.activePassiveServer = ps;
            state.passiveSocket = null;
            const p = ps.address().port;
            control.write(
              `227 Entering Passive Mode (127,0,0,1,${p >> 8},${p & 255})\r\n`
            );
          });
        } else if (cmd === "QUIT") {
          control.end("221 Goodbye\r\n");
        } else {
          control.write("200 OK\r\n");
        }
      }
    });
  });

  function withPassiveSocket(fn) {
    if (state.passiveSocket) {
      fn(state.passiveSocket);
    } else if (state.activePassiveServer) {
      state.activePassiveServer.once("connection", psock => fn(psock));
    }
  }

  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        state,
        withPassiveSocket,
        close() {
          return new Promise(done => {
            state.controlSockets.forEach(s => s.destroy());
            state.passiveServers.forEach(ps => ps.close());
            server.close(() => done());
          });
        }
      });
    });
  });
}

describe("jsftp security & transfer tests", function() {
  let mockServer;
  let ftp;

  afterEach(async function() {
    if (ftp) {
      ftp.destroy();
      ftp = null;
    }
    if (mockServer) {
      await mockServer.close();
      mockServer = null;
    }
  });

  describe("CRLF / NUL command injection protection", function() {
    it("rejects CR, LF, and NUL in raw(), execute(), and send()", async function() {
      mockServer = await createMockFtpServer();
      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret"
      });

      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const payloads = [
        "file\r\nDELE important.txt",
        "file\nDELE important.txt",
        "file\rDELE important.txt",
        "file\0DELE important.txt"
      ];

      for (const payload of payloads) {
        const err = await new Promise(resolve => {
          ftp.raw("cwd", payload, e => resolve(e));
        });
        assert.ok(err instanceof Error);
        assert.throws(() => ftp.send(`cwd ${payload}`));
      }

      const emptyErr = await new Promise(resolve => {
        ftp.execute("", e => resolve(e));
      });
      assert.ok(emptyErr instanceof Error);

      assert.strictEqual(
        mockServer.state.commands.some(c => c.indexOf("DELE") !== -1),
        false
      );
    });

    it("rejects injected paths before opening PASV connections", async function() {
      mockServer = await createMockFtpServer();
      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret"
      });

      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const badPath = "a\r\nDELE x";

      const listErr = await new Promise(resolve => ftp.list(badPath, resolve));
      const getErr = await new Promise(resolve =>
        ftp.getGetSocket(badPath, resolve)
      );
      const putErr = await new Promise(resolve =>
        ftp.put(Buffer.from("hi"), badPath, resolve)
      );

      assert.ok(listErr instanceof Error);
      assert.ok(getErr instanceof Error);
      assert.ok(putErr instanceof Error);
      assert.strictEqual(
        mockServer.state.commands.some(c => c.toUpperCase() === "PASV"),
        false
      );
    });

    it("propagates auth errors instead of executing commands unauthenticated", async function() {
      mockServer = await createMockFtpServer();
      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice\r\nDELE x",
        pass: "secret"
      });

      const err = await new Promise(resolve => ftp.raw("pwd", resolve));
      assert.ok(err instanceof Error);
      assert.strictEqual(
        mockServer.state.commands.some(c => c.toUpperCase() === "PWD"),
        false
      );
    });
  });

  describe("PASV host & port validation (SSRF / FTP bounce)", function() {
    it("ignores server-advertised PASV IP and uses control peer address", function() {
      const client = Object.create(Ftp.prototype);
      client.host = "ftp.example.com";
      client.socket = { remoteAddress: "10.0.0.5" };

      const result = client.getPasvPort(
        "227 Entering Passive Mode (169,254,169,254,0,80)."
      );
      assert.deepStrictEqual(result, { host: "10.0.0.5", port: 80 });
    });

    it("uses configured host when custom createSocket is provided", function() {
      const client = Object.create(Ftp.prototype);
      client.host = "ftp.example.com";
      client.createSocket = () => {};
      client.socket = { remoteAddress: "10.0.0.5" };

      const result = client.getPasvPort(
        "227 Entering Passive Mode (169,254,169,254,1,187)."
      );
      assert.deepStrictEqual(result, { host: "ftp.example.com", port: 443 });
    });

    it("rejects out-of-range, negative, and zero PASV ports", function() {
      const client = Object.create(Ftp.prototype);
      client.host = "ftp.example.com";
      client.socket = { remoteAddress: "10.0.0.5" };

      assert.strictEqual(client.getPasvPort("227 (1,2,3,4,0,0)"), null);
      assert.strictEqual(client.getPasvPort("227 (1,2,3,4,-1,10)"), null);
      assert.strictEqual(client.getPasvPort("227 (1,2,3,4,256,10)"), null);
      assert.strictEqual(client.getPasvPort("227 (1,2,3,4,10,-5)"), null);
      assert.strictEqual(client.getPasvPort("227 (1,2,3,4,10,256)"), null);
    });
  });

  describe("Bounded buffering and transfer deadlines", function() {
    it("rejects oversized single-line control response in a single chunk", async function() {
      mockServer = await createMockFtpServer({
        NOOP({ control }) {
          control.write("200 " + "A".repeat(200) + "\r\n");
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        maxResponseSize: 64
      });

      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      let callbackCalled = false;
      const err = await new Promise(resolve => {
        ftp.once("error", resolve);
        ftp.raw("noop", () => {
          callbackCalled = true;
        });
      });

      assert.strictEqual(err.code, "EFBIG");
      assert.strictEqual(callbackCalled, false);
    });

    it("rejects oversized multiline control response across chunks", async function() {
      mockServer = await createMockFtpServer({
        STAT({ control }) {
          control.write("211-start\r\n");
          for (let i = 0; i < 20; i++) {
            control.write(" line-" + i + "-" + "B".repeat(20) + "\r\n");
          }
          control.write("211 end\r\n");
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        maxResponseSize: 100
      });

      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const err = await new Promise(resolve => {
        ftp.once("error", resolve);
        ftp.raw("stat", () => {});
      });

      assert.strictEqual(err.code, "EFBIG");
    });

    it("rejects oversized unterminated control response without newline", async function() {
      mockServer = await createMockFtpServer({
        NOOP({ control }) {
          control.write("200 " + "Z".repeat(200));
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        maxResponseSize: 64
      });

      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const err = await new Promise(resolve => {
        ftp.once("error", resolve);
        ftp.raw("noop", () => {});
      });

      assert.strictEqual(err.code, "EFBIG");
    });

    it("rejects oversized listing and recovers for subsequent commands", async function() {
      mockServer = await createMockFtpServer({
        LIST({ control }) {
          control.write("150 Listing\r\n");
          mockServer.withPassiveSocket(psock => {
            psock.write("x".repeat(256));
          });
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret",
        maxListingSize: 64,
        transferTimeout: 500
      });

      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const listErr = await new Promise(resolve => ftp.list("dir", resolve));
      assert.strictEqual(listErr.code, "EFBIG");

      // Subsequent command must not deadlock waiting on the aborted transfer
      const pwdRes = await new Promise((resolve, reject) => {
        ftp.raw("pwd", (err, res) => (err ? reject(err) : resolve(res)));
      });
      assert.strictEqual(pwdRes.code, 257);
    });
  });

  describe("Transfer completion, flush, and truncation detection", function() {
    it("waits for 226 and writeStream flush on local get(), and rejects late 426", async function() {
      let failMode = false;
      mockServer = await createMockFtpServer({
        RETR({ control, arg }) {
          control.write("150 Opening data connection\r\n");
          mockServer.withPassiveSocket(psock => {
            psock.end("payload-" + arg);
            setTimeout(() => {
              if (failMode) {
                control.write("426 Transfer aborted\r\n");
              } else {
                control.write("226 Transfer complete\r\n");
              }
            }, 60);
          });
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret"
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const dest = path.join(os.tmpdir(), `jsftp-sec-get-${process.pid}.txt`);
      try {
        const start = Date.now();
        const err = await new Promise(resolve => ftp.get("ok.txt", dest, resolve));
        assert.ifError(err);
        assert.ok(Date.now() - start >= 45);
        assert.strictEqual(fs.readFileSync(dest, "utf8"), "payload-ok.txt");

        failMode = true;
        const failErr = await new Promise(resolve =>
          ftp.get("bad.txt", dest + ".fail", resolve)
        );
        assert.ok(failErr instanceof Error);
        assert.strictEqual(failErr.code, 426);
      } finally {
        [dest, dest + ".fail"].forEach(f => {
          try {
            fs.unlinkSync(f);
          } catch (e) {}
        });
      }
    });

    it("streams local file and Readable in put() with progress and checks 226/426", async function() {
      let failMode = false;
      mockServer = await createMockFtpServer({
        STOR({ control, state }) {
          control.write("150 Ok to send\r\n");
          mockServer.withPassiveSocket(psock => {
            const chunks = [];
            psock.on("data", c => chunks.push(c));
            psock.on("end", () => {
              state.uploaded = Buffer.concat(chunks);
              psock.end();
              setTimeout(() => {
                if (failMode) {
                  control.write("426 Upload failed\r\n");
                } else {
                  control.write("226 Upload complete\r\n");
                }
              }, 40);
            });
          });
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret"
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const progressEvents = [];
      ftp.on("progress", p => progressEvents.push(p));

      const src = path.join(os.tmpdir(), `jsftp-sec-put-${process.pid}.txt`);
      fs.writeFileSync(src, "hello streaming upload!");
      try {
        const err = await new Promise(resolve =>
          ftp.put(src, "remote.txt", resolve)
        );
        assert.ifError(err);
        assert.strictEqual(
          mockServer.state.uploaded.toString("utf8"),
          "hello streaming upload!"
        );
        assert.ok(progressEvents.length > 0);
        assert.strictEqual(progressEvents[0].action, "put");
        assert.strictEqual(typeof progressEvents[0].transferred, "number");

        failMode = true;
        const readable = new stream.PassThrough();
        readable.end("partial");
        const failErr = await new Promise(resolve =>
          ftp.put(readable, "remote2.txt", resolve)
        );
        assert.ok(failErr instanceof Error);
        assert.strictEqual(failErr.code, 426);
      } finally {
        try {
          fs.unlinkSync(src);
        } catch (e) {}
      }
    });

    it("does not report success when upload data socket closes before stream ends", async function() {
      mockServer = await createMockFtpServer({
        STOR({ control }) {
          control.write("150 Ok to send\r\n");
          mockServer.withPassiveSocket(psock => {
            psock.once("data", () => {
              // Prematurely close passive socket and lie with 226
              psock.destroy();
              setTimeout(() => control.write("226 Fake complete\r\n"), 20);
            });
          });
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret"
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const slowStream = new stream.Readable({
        read() {}
      });
      slowStream.push("first-chunk");

      const err = await new Promise(resolve =>
        ftp.put(slowStream, "truncated.txt", resolve)
      );
      assert.ok(err instanceof Error);
    });

    it("supports piping getGetSocket into getPutSocket for buffered transfers", async function() {
      mockServer = await createMockFtpServer({
        RETR({ control }) {
          control.write("150 Opening\r\n");
          mockServer.withPassiveSocket(psock => {
            psock.end("copy-me");
            control.write("226 Done\r\n");
          });
        },
        STOR({ control, state }) {
          control.write("150 Ready\r\n");
          mockServer.withPassiveSocket(psock => {
            const chunks = [];
            psock.on("data", c => chunks.push(c));
            psock.on("end", () => {
              state.uploaded = Buffer.concat(chunks);
              psock.end();
              control.write("226 Stored\r\n");
            });
          });
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret"
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const readable = await new Promise((resolve, reject) => {
        ftp.getGetSocket("src.txt", (err, sock) =>
          err ? reject(err) : resolve(sock)
        );
      });

      const putErr = await new Promise(resolve =>
        ftp.getPutSocket(readable, "dst.txt", resolve)
      );
      assert.ifError(putErr);
      assert.strictEqual(mockServer.state.uploaded.toString("utf8"), "copy-me");
    });

    it("emits only one error on passive transfer timeout", async function() {
      mockServer = await createMockFtpServer({
        RETR({ control }) {
          control.write("150 Hanging transfer\r\n");
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret",
        timeout: 150,
        transferTimeout: 150
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const readable = await new Promise((resolve, reject) => {
        ftp.getGetSocket("hang.txt", (err, sock) =>
          err ? reject(err) : resolve(sock)
        );
      });

      const errors = [];
      readable.on("error", e => errors.push(e));
      readable.resume();

      await new Promise(resolve => setTimeout(resolve, 350));
      assert.strictEqual(errors.length, 1);
      assert.strictEqual(errors[0].code, "ETIMEDOUT");
    });

    it("fails active transfer immediately when control connection drops", async function() {
      mockServer = await createMockFtpServer({
        LIST({ control }) {
          control.write("150 Listing\r\n");
          mockServer.withPassiveSocket(psock => {
            psock.end("-rw-r--r-- 1 u g 4 Jan 01 00:00 hi.txt\r\n");
            setTimeout(() => control.destroy(), 30);
          });
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret",
        transferTimeout: 5000
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const start = Date.now();
      const err = await new Promise(resolve => ftp.list("dir", resolve));
      assert.ok(err instanceof Error);
      assert.ok(Date.now() - start < 1000);
    });

    it("waits for 226 on list() and rejects late 426", async function() {
      let failMode = false;
      mockServer = await createMockFtpServer({
        LIST({ control }) {
          control.write("150 Listing\r\n");
          mockServer.withPassiveSocket(psock => {
            psock.end("-rw-r--r-- 1 u g 4 Jan 01 00:00 hi.txt\r\n");
            setTimeout(() => {
              if (failMode) {
                control.write("426 Listing aborted\r\n");
              } else {
                control.write("226 Listing complete\r\n");
              }
            }, 40);
          });
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret"
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const listing = await new Promise((resolve, reject) => {
        ftp.list("dir", (err, res) => (err ? reject(err) : resolve(res)));
      });
      assert.ok(listing.indexOf("hi.txt") !== -1);

      failMode = true;
      const err = await new Promise(resolve => ftp.list("dir", resolve));
      assert.ok(err instanceof Error);
      assert.strictEqual(err.code, 426);
    });
  });

  describe("Debug log credential redaction", function() {
    it("redacts PASS and ACCT arguments including with leading whitespace", async function() {
      mockServer = await createMockFtpServer();
      const captured = [];
      const prevLog = debug.log;
      const prevEnabled = debug.disable();
      debug.enable("jsftp:command");
      debug.log = (...args) => captured.push(args.join(" "));

      try {
        ftp = new Ftp({
          host: "127.0.0.1",
          port: mockServer.port,
          user: "alice",
          pass: "s3cr3t-password"
        });

        await new Promise((resolve, reject) => {
          ftp.auth("alice", "s3cr3t-password", err =>
            err ? reject(err) : resolve()
          );
        });
        await new Promise((resolve, reject) => {
          ftp.execute("  PASS another-secret", err =>
            err ? reject(err) : resolve()
          );
        });
        await new Promise((resolve, reject) => {
          ftp.raw("acct", "acct-secret", err =>
            err ? reject(err) : resolve()
          );
        });
      } finally {
        debug.log = prevLog;
        debug.enable(prevEnabled);
      }

      const joined = captured.join("\n");
      assert.strictEqual(joined.indexOf("s3cr3t-password"), -1);
      assert.strictEqual(joined.indexOf("another-secret"), -1);
      assert.strictEqual(joined.indexOf("acct-secret"), -1);
      assert.ok(joined.indexOf("pass [REDACTED]") !== -1);
      assert.ok(joined.indexOf("PASS [REDACTED]") !== -1);
      assert.ok(joined.indexOf("acct [REDACTED]") !== -1);
    });
  });

  describe("Consistent Error objects and native parser integration", function() {
    it("returns an Error instance with code and response for FTP errors and empty listings", async function() {
      mockServer = await createMockFtpServer({
        CWD({ control }) {
          control.write("550 Directory not found\r\n");
        },
        LIST({ control }) {
          control.write("150 Listing\r\n");
          mockServer.withPassiveSocket(psock => {
            psock.end();
            control.write("226 Empty listing\r\n");
          });
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret"
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const cwdErr = await new Promise(resolve =>
        ftp.raw("cwd", "/missing", resolve)
      );
      assert.ok(cwdErr instanceof Error);
      assert.strictEqual(cwdErr.code, 550);
      assert.deepStrictEqual(cwdErr.response, {
        code: 550,
        text: "550 Directory not found"
      });

      const listErr = await new Promise(resolve => ftp.list("empty", resolve));
      assert.ok(listErr instanceof Error);
      assert.strictEqual(listErr.code, 451);
      assert.strictEqual(listErr.response.code, 451);
      assert.ok(listErr.response.text.indexOf("empty") !== -1);
    });

    it("handles RFC 959 multiline responses containing embedded non-matching reply codes", async function() {
      mockServer = await createMockFtpServer({
        STAT({ control }) {
          control.write(
            "211-Status:\r\n" +
              "500 continuation line that looks like an error\r\n" +
              "211 End of status\r\n"
          );
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret"
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const res = await new Promise((resolve, reject) => {
        ftp.raw("stat", (err, data) => (err ? reject(err) : resolve(data)));
      });
      assert.strictEqual(res.code, 211);
      assert.ok(res.text.indexOf("500 continuation line") !== -1);
    });

    it("normalizes ls() filenames to UTF-8 NFC without unorm", async function() {
      const nfdName = "cafe\u0301.txt"; // e + combining acute accent
      mockServer = await createMockFtpServer({
        LIST({ control }) {
          control.write("150 Listing\r\n");
          mockServer.withPassiveSocket(psock => {
            psock.end(
              `-rw-r--r-- 1 user group 12 Jan 01 00:00 ${nfdName}\r\n`
            );
            control.write("226 Done\r\n");
          });
        }
      });

      ftp = new Ftp({
        host: "127.0.0.1",
        port: mockServer.port,
        user: "alice",
        pass: "secret",
        useList: true
      });
      await new Promise((resolve, reject) => {
        ftp.auth("alice", "secret", err => (err ? reject(err) : resolve()));
      });

      const files = await new Promise((resolve, reject) => {
        ftp.ls(".", (err, res) => (err ? reject(err) : resolve(res)));
      });
      assert.strictEqual(files.length, 1);
      assert.strictEqual(files[0].name, "caf\u00e9.txt");
    });
  });
});
