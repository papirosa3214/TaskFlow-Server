#!/usr/bin/python3 -I
"""Git transport for tfrole, executed as taskflow by one narrow sudoers rule.

The role receives Git's upload/receive-pack stream, never owner credentials.
Only the two TaskFlow GitHub repositories and fixed SSH options are accepted.
"""
import os
import pwd
import shlex
import sys

REPOSITORIES = frozenset(("papirosa3214/New-Todoist.git", "papirosa3214/TaskFlowNativeBuild.git"))

def ssh_command(argv):
    args = list(argv)
    if args[:2] == ["-o", "SendEnv=GIT_PROTOCOL"]:
        args = args[2:]
    if len(args) != 2 or args[0] != "git@github.com":
        raise ValueError("Git transport allows only git@github.com and a repository operation")
    operation = shlex.split(args[1])
    if len(operation) != 2 or operation[0] not in ("git-upload-pack", "git-receive-pack"):
        raise ValueError("Only Git upload-pack/receive-pack operations are allowed")
    repository = operation[1].removeprefix("/")
    if repository not in REPOSITORIES:
        raise ValueError("Repository is outside the TaskFlow allowlist")
    return [
        "/usr/bin/ssh", "-F", "/home/taskflow/.ssh/config",
        "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
        "-T", "git@github.com", f"{operation[0]} '{repository}'",
    ]

def main():
    try:
        command = ssh_command(sys.argv[1:])
        if pwd.getpwuid(os.getuid()).pw_name != "taskflow":
            raise ValueError("Run through the configured tfrole sudo transport")
    except ValueError as error:
        print(f"TaskFlow Git transport: {error}", file=sys.stderr)
        return 126
    # No role-controlled environment reaches the credential-holding process.
    environment = {"HOME": "/home/taskflow", "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
    if os.environ.get("GIT_PROTOCOL") == "version=2":
        environment["GIT_PROTOCOL"] = "version=2"
    os.execve(command[0], command, environment)
    return 126

if __name__ == "__main__":
    sys.exit(main())
