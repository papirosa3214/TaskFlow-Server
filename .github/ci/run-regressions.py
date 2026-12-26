#!/usr/bin/env python3
"""Run each exact Vitest regression file in its own bounded process.
No raw tool/model output is uploaded as a public CI artifact.
"""
import hashlib, json, os, pathlib, re, signal, subprocess, sys

base, head, out = map(pathlib.Path, sys.argv[1:4])
manifest = head / ".github/ci/pr-critical-tests.txt"
names = {line.strip() for line in manifest.read_text().splitlines() if line.strip()}
base_sha = subprocess.check_output(["git","-C",str(base),"rev-parse","HEAD"],text=True).strip()
head_sha = subprocess.check_output(["git","-C",str(head),"rev-parse","HEAD"],text=True).strip()
changed = subprocess.check_output(["git","-C",str(head),"diff","--name-only","--diff-filter=ACMR","-z",base_sha,head_sha]).decode().split("\0")
names.update(n.removeprefix("server/") for n in changed
             if n.startswith(("server/test/","server/src/")) and n.endswith(".test.ts"))
if not names: raise RuntimeError("empty regression manifest")

def run_suite(label, root):
    files = sorted(n for n in names if (root/"server"/n).is_file())
    if not files: raise RuntimeError("empty critical regression suite")
    aggregate = {"numTotalTests":0,"numFailedTests":0,"numFailedTestSuites":0,"testResults":[],"success":True}
    for i, test in enumerate(files):
        print(f"{label} {i+1}/{len(files)}: {test}",flush=True)
        report = out / f"{label}-{i}.json"
        log = out / f"{label}-{i}.log"
        command = ["npx","vitest","run",test,"--maxWorkers=1","--reporter=json","--outputFile",str(report)]
        with log.open("wb") as stream:
            proc = subprocess.Popen(command,cwd=root/"server",stdout=stream,stderr=subprocess.STDOUT,start_new_session=True)
            try:
                # The full chat route file includes intentionally bounded
                # async waits; measured on the unchanged base it runs >90s.
                # Give BOTH revisions the identical larger time budget only
                # for this file. Assertions, manifest and regression gate are unchanged.
                timeout = 240 if test == "test/chats-online.test.ts" else 90
                code = proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid,signal.SIGKILL)
                proc.wait()
                raise RuntimeError(f"Vitest infrastructure timeout: {label}: {test}") from None
        if code not in (0,1) or not report.is_file():
            raise RuntimeError(f"Missing test report: {label}: {test}: exit {code}")
        data=json.loads(report.read_text())
        if not data.get("testResults") or (code and data.get("success") is not False):
            raise RuntimeError(f"Invalid test result: {label}: {test}")
        for key in ("numTotalTests","numFailedTests","numFailedTestSuites"):
            aggregate[key]+=data[key]
        aggregate["testResults"].extend(data["testResults"])
        aggregate["success"] = aggregate["success"] and data.get("success") is True
        if test == "test/remoteThreadGateway.test.ts" and not data.get("success"):
            # Emit only allowlisted synthetic counts, not arbitrary tool/model output.
            for diag in re.findall(r"TF_GATEWAY_DIAGNOSTIC state=(?:offline|unsupported|already_claimed|stopped|uncertain) calls=\d+ files=\d+ services=\d+ asked=\d+", log.read_text(errors="replace")):
                print(diag[:200], flush=True)
        report.unlink()
        log.unlink()
    return aggregate

# Bootstrap only: the parentless initial revision uses /proc as an error
# fixture. Node 22 can hang synchronously in recursive mkdir there, defeating
# Vitest timeouts. Use the same deterministic ENOTDIR fixture on BOTH revisions.
# The complete original file is pinned; no test assertions or code are changed.
if base_sha == "0dee2c17f8081aa2c488a65bb41ed010faf08d2b" and base_sha != head_sha:
    fixture = base / "server/test/toolResultArtifact.test.ts"
    raw = fixture.read_bytes()
    if hashlib.sha256(raw).hexdigest() != "746bea9801fa479effe93df84bc38d430cfa14042637103237cb2e0c8cd6bc48":
        raise RuntimeError("Unexpected bootstrap fixture contents")
    source = raw.decode()
    assert source.count('"/proc/tf-not-writable"') == 3
    source = source.replace('"/proc/tf-not-writable"', 'blockedDirectory()')
    marker = '/** Результат инструмента в форме Pi. */'
    assert source.count(marker) == 1
    source = source.replace(marker, """// ENOTDIR is deterministic on every OS and as root. Node 22 may hang
// indefinitely when recursively creating an absent directory under /proc.
function blockedDirectory(): string {
  const parent = path.join(dir, "ordinary-file");
  fs.writeFileSync(parent, "not a directory");
  return path.join(parent, "unwritable");
}

""" + marker)
    fixture.write_text(source)
    print("Applied pinned, fixture-only bootstrap compatibility fix", flush=True)

old=run_suite("base",base)
new=old if head_sha==base_sha else run_suite("head",head)
# Initial no-parent main is only a baseline observation. A real PR compares
# distinct exact revisions. For equal SHAs the same checkout path is used.
(out/"base.json").write_text(json.dumps(old))
(out/"head.json").write_text(json.dumps(new))
