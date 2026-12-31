"""One fixed pytest target. Never fall back to running it on the host."""

import errno
import subprocess
import sys
import sysconfig
import tempfile
from pathlib import Path

BWRAP = "/usr/bin/bwrap"
WORKER = Path(__file__).with_name("_worker.py")
TIMEOUT = 5


def _runtime():
    # Mount just the interpreter, its runtime and pytest dependencies.
    version = f"python{sys.version_info.major}.{sys.version_info.minor}"
    stdlib = Path(sysconfig.get_path("stdlib"))
    site = Path(sysconfig.get_path("purelib"))
    mounts = [
        (Path(sys.executable).resolve(), "/runtime/bin/python"),
        (stdlib, f"/runtime/lib/{version}"),
        (WORKER, "/worker.py"),
    ]
    for name in ("pytest", "_pytest", "py.py", "iniconfig", "packaging", "pluggy", "pygments"):
        mounts.append((site / name, f"/deps/{name}"))
    for library in Path(sys.base_prefix, "lib").glob("libpython*.so*"):
        mounts.append((library, f"/runtime/lib/{library.name}"))
    args = []
    for source, target in mounts:
        args.extend(["--ro-bind", str(source), target])
    if (stdlib / "site-packages").exists():
        args.extend(["--tmpfs", f"/runtime/lib/{version}/site-packages"])
    return args


def _isolate(project, policy_fd):
    return [
        BWRAP,
        "--die-with-parent",
        "--new-session",
        "--unshare-user",
        "--unshare-pid",
        "--unshare-uts",
        "--unshare-ipc",
        "--cap-drop",
        "ALL",
        "--seccomp",
        str(policy_fd),
        "--clearenv",
        # The hosted CPython runtime has libpython outside the system linker paths.
        "--setenv",
        "LD_LIBRARY_PATH",
        "/runtime/lib",
        "--setenv",
        "PYTEST_DISABLE_PLUGIN_AUTOLOAD",
        "1",
        "--ro-bind",
        "/usr/lib",
        "/usr/lib",
        "--ro-bind-try",
        "/usr/lib64",
        "/usr/lib64",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib64",
        "/lib64",
        *_runtime(),
        "--ro-bind",
        str(project),
        "/project",
        "--chdir",
        "/project",
        "--tmpfs",
        "/tmp",
        "--remount-ro",
        "/",
        "--",
        "/runtime/bin/python",
        "-I",
        "-B",
        "-S",
        "-X",
        "utf8",
        "/worker.py",
    ]


def run_assertion(test_source, implementation, *, timeout=None):
    import pyseccomp

    with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryFile() as policy:
        project = Path(directory)
        (project / "test_review.py").write_bytes(test_source)
        (project / "review.py").write_bytes(implementation)
        guard = pyseccomp.SyscallFilter(defaction=pyseccomp.ALLOW)
        for syscall in (
            "socket",
            "socketpair",
            "io_uring_setup",
            "clone",
            "clone3",
            "fork",
            "vfork",
        ):
            guard.add_rule(pyseccomp.ERRNO(errno.EPERM), syscall)
        guard.export_bpf(policy)
        policy.seek(0)
        return subprocess.run(
            _isolate(project, policy.fileno()),
            pass_fds=(policy.fileno(),),
            env={},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=TIMEOUT if timeout is None else min(TIMEOUT, timeout),
            check=True,
        ).stdout
