#!/usr/bin/env python3
r"""Talk to the QEMU guest agent in a Windows guest through a Unix socket.

The socket is Cloud Hypervisor's `--serial socket=PATH` (or QEMU's `-serial chardev:...`), and the agent in the
guest listens on COM1 (`qemu-ga -m isa-serial -p COM1`). Every connection starts by resynchronizing, as libvirt
does: it sends 0xFF, which makes the agent drop any request a previous client left half-written, then
`guest-sync-delimited` with a fresh random id, and ignores everything the guest sent before the agent's 0xFF and
the reply carrying that id. Cloud Hypervisor hands a new client what the guest wrote while no client was attached,
so replies meant for an earlier client are never taken for this one's. Each later request carries its own id, and
only the reply with that id answers it. A request may be at most 2 KiB: the agent on a Windows serial port can lose
part of a longer one and never answer it. Everything the guest sends is printed with its control characters escaped
(\x1b, \r and the like), so it can't drive the host's terminal.

  qga.py SOCKET wait SECONDS                 wait until the agent answers
  qga.py SOCKET call COMMAND [ARGUMENTS]     run an agent command; print its "return" as JSON
  qga.py SOCKET exec PROGRAM [ARG...]        run a program in the guest and print its output
  qga.py SOCKET shutdown                     ask Windows to shut down, and stay until the VM closes the socket

Exit codes: 0 done; 1 the agent answered with an error, or the program exited with another code than 0 (qga.py
prints that code); 2 no answer in time.
"""
import base64
import json
import secrets
import socket
import sys
import time
import unicodedata

SENTINEL = b"\xff"
MAX_LINE = 1 << 20
# The agent on a Windows serial port can lose part of a request of about 4 KiB or more, and then never answers it.
MAX_REQUEST = 2048


def printable(text, keep="\n\t"):
    """The guest's text with every control character but those in keep written as an escape, such as \\x1b, so
    nothing the guest sends can drive the host's terminal."""
    return "".join(
        c if c in keep or unicodedata.category(c) not in ("Cc", "Cf", "Zl", "Zp") else c.encode("unicode_escape").decode("ascii")
        for c in text
    )


class NoAnswer(Exception):
    pass


class AgentError(Exception):
    pass


class Agent:
    def __init__(self, path, timeout):
        self.deadline = time.monotonic() + timeout
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(max(0.1, self.deadline - time.monotonic()))
        self.sock.connect(path)
        self.buffer = b""

    def close(self):
        self.sock.close()

    def _send(self, data):
        if len(data) > MAX_REQUEST:
            raise ValueError(f"the request is {len(data)} bytes; send at most {MAX_REQUEST}, for example by running a script in the guest instead")
        self.sock.sendall(data)

    def _more(self):
        left = self.deadline - time.monotonic()
        if left <= 0:
            raise NoAnswer("the guest agent didn't answer in time")
        self.sock.settimeout(left)
        try:
            data = self.sock.recv(65536)
        except socket.timeout as error:
            raise NoAnswer("the guest agent didn't answer in time") from error
        if not data:
            raise NoAnswer("the socket closed")
        self.buffer += data
        if len(self.buffer) > MAX_LINE and b"\n" not in self.buffer:
            raise NoAnswer("the guest sent a line longer than 1 MiB")

    def _line(self):
        while b"\n" not in self.buffer:
            self._more()
        line, self.buffer = self.buffer.split(b"\n", 1)
        if len(line) > MAX_LINE:
            raise NoAnswer("the guest sent a line longer than 1 MiB")
        return line

    def sync(self):
        token = secrets.randbelow(2**53)
        self._send(SENTINEL + json.dumps({"execute": "guest-sync-delimited", "arguments": {"id": token}}).encode() + b"\n")
        while True:
            while SENTINEL not in self.buffer:
                self.buffer = b""
                self._more()
            self.buffer = self.buffer.split(SENTINEL, 1)[1]
            while SENTINEL not in self.buffer:
                reply = self._reply(self._line())
                if reply is not None and reply.get("return") == token:
                    return

    @staticmethod
    def _reply(line):
        try:
            reply = json.loads(line.strip(SENTINEL).decode("utf-8", "replace") or "null")
        except ValueError:
            return None
        return reply if isinstance(reply, dict) else None

    def call(self, command, arguments=None):
        token = secrets.randbelow(2**53)
        request = {"execute": command, "id": token}
        if arguments:
            request["arguments"] = arguments
        self._send(json.dumps(request).encode() + b"\n")
        while True:
            reply = self._reply(self._line())
            if reply is None or reply.get("id") != token:
                continue
            if "error" in reply:
                error = reply["error"]
                raise AgentError(printable(str(error.get("desc", json.dumps(error))) if isinstance(error, dict) else json.dumps(error), keep=""))
            return reply.get("return")

    def send_only(self, command, arguments=None):
        """Sends a command that has no reply, then stays connected until the VM closes the socket or the time is
        up: closing at once can drop bytes the guest hasn't read yet (QEMU discards them)."""
        request = {"execute": command}
        if arguments:
            request["arguments"] = arguments
        self._send(json.dumps(request).encode() + b"\n")
        try:
            while True:
                self.buffer = b""
                self._more()
        except NoAnswer:
            pass


def connect(path, timeout):
    agent = Agent(path, timeout)
    agent.sync()
    return agent


def wait(path, seconds):
    deadline = time.monotonic() + seconds
    while True:
        try:
            connect(path, min(10, max(1, deadline - time.monotonic()))).close()
            return
        except (NoAnswer, OSError):
            if time.monotonic() >= deadline:
                raise NoAnswer(f"the guest agent didn't answer within {seconds} s")
            time.sleep(2)


def run(path, argv, timeout):
    agent = connect(path, timeout)
    started = agent.call("guest-exec", {"path": argv[0], "arg": argv[1:], "capture-output": True})
    while True:
        status = agent.call("guest-exec-status", {"pid": started["pid"]})
        if status.get("exited"):
            break
        time.sleep(0.5)
    agent.close()
    for name, stream in (("out-data", sys.stdout), ("err-data", sys.stderr)):
        if status.get(name):
            text = base64.b64decode(status[name]).decode("utf-8", "backslashreplace").replace("\r\n", "\n")
            stream.write(printable(text))
            stream.flush()
    code = status.get("exitcode", 1)
    if not isinstance(code, int):
        code = 1
    if code != 0:
        print(f"qga: {printable(argv[0], keep='')} exited {code}", file=sys.stderr)
    return code


def main(argv):
    if len(argv) < 3:
        sys.exit(__doc__)
    path, action, rest = argv[1], argv[2], argv[3:]
    try:
        if action == "wait":
            wait(path, float(rest[0]))
        elif action == "call":
            agent = connect(path, 600)
            result = agent.call(rest[0], json.loads(rest[1]) if len(rest) > 1 else None)
            agent.close()
            print(json.dumps(result))
        elif action == "exec":
            sys.exit(0 if run(path, rest, 1800) == 0 else 1)
        elif action == "shutdown":
            agent = connect(path, 120)
            agent.send_only("guest-shutdown", {"mode": "powerdown"})
            agent.close()
        else:
            sys.exit(__doc__)
    except AgentError as error:
        print(f"qga: the guest agent refused: {error}", file=sys.stderr)
        sys.exit(1)
    except ValueError as error:
        print(f"qga: {error}", file=sys.stderr)
        sys.exit(1)
    except (NoAnswer, OSError) as error:
        print(f"qga: {error}", file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main(sys.argv)
