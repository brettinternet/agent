#!/usr/bin/env python3
"""
Linux Landlock LSM per-request filesystem sandbox wrapper for the compute sidecar.

Restricts the target command so it can read-write ONLY its per-request working
directory (plus /dev/null, /dev/zero, /dev/urandom) and read-only system paths
(/usr, /lib, /lib64, /bin, /etc, /proc, /dev). Sibling request directories and
/app are denied by the kernel with EACCES.

Works inside hardened unprivileged containers (`cap_drop: ALL`,
`no-new-privileges: true`, `read_only: true`) without requiring root,
CAP_SYS_ADMIN, or unprivileged user namespaces.

Usage:
  landlock-exec.py --probe
  landlock-exec.py --workdir <dir> [--ro <dir> ...] -- <cmd> [args...]
"""

import ctypes
import os
import stat
import sys

# Landlock syscall numbers are unified across x86_64, aarch64, and all modern Linux arches.
SYS_LANDLOCK_CREATE_RULESET = 444
SYS_LANDLOCK_ADD_RULE = 445
SYS_LANDLOCK_RESTRICT_SELF = 446

LANDLOCK_CREATE_RULESET_VERSION = 1 << 0
LANDLOCK_RULE_PATH_BENEATH = 1
PR_SET_NO_NEW_PRIVS = 38

# ABI v1 filesystem access rights
FS_EXECUTE = 1 << 0
FS_WRITE_FILE = 1 << 1
FS_READ_FILE = 1 << 2
FS_READ_DIR = 1 << 3
FS_REMOVE_DIR = 1 << 4
FS_REMOVE_FILE = 1 << 5
FS_MAKE_CHAR = 1 << 6
FS_MAKE_DIR = 1 << 7
FS_MAKE_REG = 1 << 8
FS_MAKE_SOCK = 1 << 9
FS_MAKE_FIFO = 1 << 10
FS_MAKE_BLOCK = 1 << 11
FS_MAKE_SYM = 1 << 12
FS_TRUNCATE = 1 << 14  # ABI v3 (Linux 6.2+)

ABI_V1_ALL = (1 << 13) - 1

DEFAULT_RO_DIRS = ("/usr", "/lib", "/lib64", "/bin", "/etc", "/proc", "/dev", "/sys/fs/cgroup")
DEFAULT_RW_DEVICES = ("/dev/null", "/dev/zero", "/dev/urandom")


class RulesetAttr(ctypes.Structure):
    _fields_ = [("handled_access_fs", ctypes.c_uint64)]


class PathBeneathAttr(ctypes.Structure):
    _pack_ = 1
    _fields_ = [
        ("allowed_access", ctypes.c_uint64),
        ("parent_fd", ctypes.c_int32),
    ]


def load_libc():
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    libc.prctl.restype = ctypes.c_int
    return libc


def query_abi_version(libc):
    ver = libc.syscall(
        SYS_LANDLOCK_CREATE_RULESET,
        None,
        ctypes.c_size_t(0),
        ctypes.c_uint32(LANDLOCK_CREATE_RULESET_VERSION),
    )
    if ver < 1:
        err = ctypes.get_errno()
        raise OSError(err, f"Landlock unavailable (abi={ver}, errno={err}: {os.strerror(err)})")
    return int(ver)


def add_path_rule(libc, ruleset_fd, path, access):
    if not os.path.exists(path):
        return
    st = os.stat(path)
    is_dir = stat.S_ISDIR(st.st_mode)
    effective_access = access
    if not is_dir:
        # Non-directory paths may only grant file-applicable rights.
        effective_access &= FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_TRUNCATE
    fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
    try:
        rule = PathBeneathAttr(allowed_access=effective_access, parent_fd=fd)
        rc = libc.syscall(
            SYS_LANDLOCK_ADD_RULE,
            ctypes.c_int(ruleset_fd),
            ctypes.c_uint32(LANDLOCK_RULE_PATH_BENEATH),
            ctypes.byref(rule),
            ctypes.c_uint32(0),
        )
        if rc != 0:
            err = ctypes.get_errno()
            raise OSError(err, f"landlock_add_rule({path}) failed: {os.strerror(err)}")
    finally:
        os.close(fd)


def apply_landlock(workdir, extra_ro):
    libc = load_libc()
    abi = query_abi_version(libc)

    handled_fs = ABI_V1_ALL
    if abi >= 3:
        handled_fs |= FS_TRUNCATE

    dir_ro = FS_EXECUTE | FS_READ_FILE | FS_READ_DIR
    dir_rw = (
        dir_ro
        | FS_WRITE_FILE
        | FS_REMOVE_DIR
        | FS_REMOVE_FILE
        | FS_MAKE_DIR
        | FS_MAKE_REG
        | FS_MAKE_SYM
        | FS_MAKE_FIFO
    )
    file_rw = FS_READ_FILE | FS_WRITE_FILE
    if abi >= 3:
        dir_rw |= FS_TRUNCATE
        file_rw |= FS_TRUNCATE

    attr = RulesetAttr(handled_access_fs=handled_fs)
    ruleset_fd = libc.syscall(
        SYS_LANDLOCK_CREATE_RULESET,
        ctypes.byref(attr),
        ctypes.c_size_t(ctypes.sizeof(attr)),
        ctypes.c_uint32(0),
    )
    if ruleset_fd < 0:
        err = ctypes.get_errno()
        raise OSError(err, f"landlock_create_ruleset failed: {os.strerror(err)}")

    try:
        seen = set()
        for path in (*DEFAULT_RO_DIRS, *extra_ro):
            if path and path not in seen:
                seen.add(path)
                add_path_rule(libc, ruleset_fd, path, dir_ro)
        for dev in DEFAULT_RW_DEVICES:
            add_path_rule(libc, ruleset_fd, dev, file_rw)
        add_path_rule(libc, ruleset_fd, workdir, dir_rw)

        if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
            err = ctypes.get_errno()
            raise OSError(err, f"prctl(PR_SET_NO_NEW_PRIVS) failed: {os.strerror(err)}")

        if libc.syscall(SYS_LANDLOCK_RESTRICT_SELF, ctypes.c_int(ruleset_fd), ctypes.c_uint32(0)) != 0:
            err = ctypes.get_errno()
            raise OSError(err, f"landlock_restrict_self failed: {os.strerror(err)}")
    finally:
        os.close(ruleset_fd)

    return abi


def main():
    args = sys.argv[1:]
    if args == ["--probe"]:
        try:
            libc = load_libc()
            abi = query_abi_version(libc)
            # Also verify ruleset creation + restrict_self works in this container context.
            attr = RulesetAttr(handled_access_fs=ABI_V1_ALL)
            fd = libc.syscall(
                SYS_LANDLOCK_CREATE_RULESET,
                ctypes.byref(attr),
                ctypes.c_size_t(ctypes.sizeof(attr)),
                ctypes.c_uint32(0),
            )
            if fd < 0:
                err = ctypes.get_errno()
                raise OSError(err, f"landlock_create_ruleset failed: {os.strerror(err)}")
            try:
                if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
                    err = ctypes.get_errno()
                    raise OSError(err, f"prctl(PR_SET_NO_NEW_PRIVS) failed: {os.strerror(err)}")
                if libc.syscall(SYS_LANDLOCK_RESTRICT_SELF, ctypes.c_int(fd), ctypes.c_uint32(0)) != 0:
                    err = ctypes.get_errno()
                    raise OSError(err, f"landlock_restrict_self failed: {os.strerror(err)}")
            finally:
                os.close(fd)
            print(f"landlock-abi={abi}")
            return 0
        except Exception as exc:
            sys.stderr.write(f"{exc}\n")
            return 1

    workdir = None
    extra_ro = []
    cmd = []
    i = 0
    while i < len(args):
        arg = args[i]
        if arg == "--":
            cmd = args[i + 1 :]
            break
        if arg == "--workdir" and i + 1 < len(args):
            workdir = args[i + 1]
            i += 2
            continue
        if arg == "--ro" and i + 1 < len(args):
            extra_ro.append(args[i + 1])
            i += 2
            continue
        sys.stderr.write(f"Unknown argument: {arg}\n")
        return 2

    if not workdir or not cmd:
        sys.stderr.write("Usage: landlock-exec.py --workdir <dir> [--ro <dir>...] -- <cmd> [args...]\n")
        return 2

    try:
        apply_landlock(workdir, extra_ro)
    except Exception as exc:
        sys.stderr.write(f"Landlock sandbox setup failed: {exc}\n")
        return 126

    os.execv(cmd[0], cmd)


if __name__ == "__main__":
    raise SystemExit(main())
