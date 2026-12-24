"""Programmatic tool calling: the agent writes a program, not a call sequence.

This is the mechanism that removes the "one command, one model round trip"
pattern. Instead of asking the model what to run next after every result,
the model writes one program that calls tools in a loop, filters and
aggregates the results, and returns only the part that matters.

The program runs in a separate Node process with no direct filesystem,
network, or process access. The only capability it has is calling tools
that are already registered, and every such call goes through the same
policy check as a direct call.

Protocol: the child writes RPC requests as lines prefixed with __RPC__ on
stdout; the parent answers on the child's stdin. Everything else the child
prints is program output.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path

from .tools import ToolRegistry

RPC_PREFIX = "__RPC__"

_LAUNCHER = """import { bootstrap } from '%s';
await bootstrap(process.argv[3]);
"""

_BRIDGE_MODULE = r"""
import { createInterface } from 'node:readline';

export async function bootstrap(programPath) {
  const calls = [];

  const answers = [];
  const waiters = [];
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      parsed = { ok: false, error: 'unparseable bridge answer' };
    }
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else answers.push(parsed);
  });

  function nextAnswer() {
    if (answers.length) return Promise.resolve(answers.shift());
    return new Promise((resolve) => waiters.push(resolve));
  }

  function send(payload) {
    process.stdout.write('__RPC__' + JSON.stringify(payload) + '\n');
  }

  const tools = new Proxy({}, {
    get(_target, name) {
      return async (args = {}) => {
        calls.push({ tool: String(name), arguments: args });
        send({ tool: String(name), arguments: args });
        return await nextAnswer();
      };
    },
  });

  const helpers = {
    async all(requests) {
      const out = [];
      for (const req of requests) {
        const fn = tools[req.tool];
        out.push(await fn(req.arguments || {}));
      }
      return out;
    },
  };

  globalThis.tools = tools;
  globalThis.helpers = helpers;

  const { pathToFileURL } = await import('node:url');
  const mod = await import(pathToFileURL(programPath).href);
  if (typeof mod.default === 'function') {
    const result = await mod.default({ tools, helpers, calls });
    if (result !== undefined && result !== null) {
      console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    }
  }

  // Close the stdin reader. Otherwise the readline interface keeps the
  // event loop alive and the child process never exits.
  rl.close();
  process.exit(0);
}
"""


@dataclass
class ProgramResult:
    ok: bool
    stdout: str = ""
    error: str = ""
    tool_calls: int = 0
    calls: list[dict] = field(default_factory=list)
    duration_ms: int = 0


class CodeModeRunner:
    """Executes agent-written programs that call tools through a bridge."""

    def __init__(
        self,
        registry: ToolRegistry,
        node_binary: str = "node",
        timeout: int = 120,
        max_output_chars: int = 40_000,
    ) -> None:
        self.registry = registry
        self.node_binary = node_binary
        self.timeout = timeout
        self.max_output_chars = max_output_chars

    def run(self, program: str, cwd: str | Path = ".") -> ProgramResult:
        before = len(self.registry.calls)
        started = time.time()

        with tempfile.TemporaryDirectory() as tmp:
            agent_path = Path(tmp) / "agent_program.mjs"
            bridge_path = Path(tmp) / "bridge.mjs"
            launcher_path = Path(tmp) / "launcher.mjs"
            stderr_path = Path(tmp) / "stderr.log"

            agent_path.write_text(program, encoding="utf-8")
            bridge_path.write_text(_BRIDGE_MODULE, encoding="utf-8")
            launcher_path.write_text(
                _LAUNCHER % bridge_path.as_uri(), encoding="utf-8"
            )
            stderr_path.write_text("", encoding="utf-8")

            try:
                proc = subprocess.Popen(
                    [
                        self.node_binary,
                        str(launcher_path),
                        str(bridge_path),
                        str(agent_path),
                    ],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=open(stderr_path, "w"),
                    text=True,
                    cwd=str(cwd),
                    env=_child_env(),
                )
            except FileNotFoundError:
                return ProgramResult(
                    ok=False,
                    error=f"node binary not found: {self.node_binary}",
                )

            output_lines: list[str] = []

            def serve() -> None:
                """Read child stdout; answer RPC requests inline."""
                assert proc.stdout is not None
                for line in proc.stdout:
                    if not line.startswith(RPC_PREFIX):
                        output_lines.append(line.rstrip("\n"))
                        continue
                    try:
                        request = json.loads(line[len(RPC_PREFIX):].strip())
                    except json.JSONDecodeError:
                        continue
                    result = self.registry.call(
                        request.get("tool", ""), request.get("arguments") or {}
                    )
                    try:
                        proc.stdin.write(json.dumps(result, ensure_ascii=False) + "\n")
                        proc.stdin.flush()
                    except (BrokenPipeError, ValueError, OSError):
                        break

            server = threading.Thread(target=serve, daemon=True)
            server.start()

            try:
                proc.wait(timeout=self.timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)

            server.join(timeout=5)
            try:
                proc.stdin.close()
            except (OSError, ValueError):
                pass
            stderr_text = stderr_path.read_text(errors="replace") if stderr_path.exists() else ""

        calls = self.registry.calls[before:]
        stdout = "\n".join(output_lines)
        if len(stdout) > self.max_output_chars:
            stdout = stdout[: self.max_output_chars] + "\n... [output trimmed]"

        exit_code = proc.returncode
        if exit_code != 0:
            return ProgramResult(
                ok=False,
                stdout=stdout,
                error=(stderr_text.strip()[-4000:] or f"program exited with code {exit_code}"),
                tool_calls=len(calls),
                calls=calls,
                duration_ms=int((time.time() - started) * 1000),
            )

        return ProgramResult(
            ok=True,
            stdout=stdout,
            tool_calls=len(calls),
            calls=calls,
            duration_ms=int((time.time() - started) * 1000),
        )


def _child_env() -> dict:
    env = dict(os.environ)
    env["NODE_OPTIONS"] = "--no-warnings"
    return env
