#!/usr/bin/env python3
"""Reject private/runtime files before commit, push, and in CI. Never print blob contents."""
import argparse
import pathlib
import re
import subprocess
import sys

BLOCK_DIRS = {"backups", "backup", "uploads", ".runtime", "kb-state", "node_modules", ".venv", "__pycache__", "dist", ".worktrees"}
SAMPLES = {".env.example", ".env.sample", ".env.template"}
SENSITIVE = re.compile(r"(?:\.(?:db|sqlite3?|bak|backup|log)(?:[.\-].*)?$|\.(?:pem|key|p12|pfx)$)", re.I)
MAX_BLOB = 10 * 1024 * 1024

def git(*args):
    return subprocess.check_output(["git", *args])

def nul(data):
    return [s.decode("utf-8", "surrogateescape") for s in data.split(b"\0") if s]

def path_reason(name):
    p = pathlib.PurePosixPath(name.lower())
    if p.parts[0] in {"archive", "workspace", "qa", "reports", "tmp"} or set(p.parts[:-1]) & BLOCK_DIRS:
        return "runtime/backup directory"
    if p.name == ".env" or (p.name.startswith(".env.") and p.name not in SAMPLES):
        return "environment credentials"
    if p.name in {"credentials.json","auth.json","tokens.json","id_rsa","id_ed25519"} or SENSITIVE.search(p.name):
        return "private database, log, backup or key"
    return None

def inspect(name, object_name):
    reason = path_reason(name)
    if reason:
        return reason
    size = int(git("cat-file", "-s", object_name))
    if size > MAX_BLOB:
        return "blob exceeds 10 MiB; store large artifacts outside Git"
    proc = subprocess.Popen(["git","cat-file","blob",object_name], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    header = proc.stdout.read(16)
    proc.stdout.close()
    proc.wait()
    if header == b"SQLite format 3\x00":
        return "SQLite binary (regardless of extension)"
    return None

def changed_in(commit):
    # Inspect each real commit, including files added then removed before PR tip.
    return nul(git("diff-tree","--root","-m","-r","--no-commit-id","--name-only","--diff-filter=ACMR","-z",commit))

def main():
    parser=argparse.ArgumentParser()
    group=parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--staged",action="store_true")
    group.add_argument("--range",nargs=2,metavar=("BASE","HEAD"))
    group.add_argument("--tree")
    args=parser.parse_args()
    checks=[]
    if args.staged:
        checks=[(name,":"+name) for name in nul(git("diff","--cached","--name-only","--diff-filter=ACMR","-z"))]
    elif args.tree:
        checks=[(name,args.tree+":"+name) for name in nul(git("ls-tree","-r","--name-only","-z",args.tree))]
    else:
        base,head=args.range
        for commit in git("rev-list","--reverse",head,"^"+base).decode().splitlines():
            for name in set(changed_in(commit)):
                checks.append((name,commit+":"+name))
    errors=[]
    for name,obj in checks:
        # A merge diff may list a path absent from its resulting tree. No blob to publish.
        if subprocess.run(["git","cat-file","-e",obj],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode:
            if args.range: continue
            raise RuntimeError("Cannot inspect Git object for "+name)
        reason=inspect(name,obj)
        if reason: errors.append((name,reason))
    for name,reason in sorted(set(errors)):
        print(f"BLOCKED: {name!r}: {reason}",file=sys.stderr)
    print(f"Repository hygiene: {len(checks)} blobs checked; {len(set(errors))} violations")
    return bool(errors)

if __name__=="__main__":
    sys.exit(main())
