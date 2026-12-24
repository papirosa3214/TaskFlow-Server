#!/usr/bin/env python3
"""Run each exact Vitest regression file in its own bounded process.
No raw tool/model output is uploaded as a public CI artifact.
"""
import json, os, pathlib, signal, subprocess, sys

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
                code = proc.wait(timeout=90)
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
        report.unlink()
        log.unlink()
    return aggregate

old=run_suite("base",base)
new=old if head_sha==base_sha else run_suite("head",head)
# Initial no-parent main is only a baseline observation. A real PR compares
# distinct exact revisions. For equal SHAs the same checkout path is used.
(out/"base.json").write_text(json.dumps(old))
(out/"head.json").write_text(json.dumps(new))
