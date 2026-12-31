"""Offline checks. Use Python 3.12 and run from this directory."""

import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import services


class BootTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        state = patch.object(services, "STATE", self.base)
        state.start()
        self.addCleanup(state.stop)

    def test_only_map_forwarded(self):
        cfg = json.loads(Path(__file__).with_name("devcontainer.json").read_text())
        self.assertEqual(cfg["forwardPorts"], [8765])
        for port in ("4317", "27417"):
            self.assertEqual(cfg["portsAttributes"][port]["onAutoForward"], "ignore")
        self.assertEqual(cfg["postStartCommand"], "bash .devcontainer/start.sh")
        self.assertFalse({"privileged", "capAdd", "securityOpt", "runArgs"} & cfg.keys())

    def test_order_and_secret_isolation(self):
        env = {"OPENAI_API_KEY": "unused", "GITHUB_TOKEN": "unused", "CODESPACE_NAME": "example"}
        with patch.dict(os.environ, env), patch.object(services, "start") as start, \
                patch.object(subprocess, "run") as configure:
            services.boot(self.base / "data")
        self.assertEqual(configure.call_args.args[0][3], "agent_lab.codespace_store")
        rows = [call.args for call in start.call_args_list]
        self.assertEqual([c[:2] for c in rows], [("mongo", 27417), ("collector", 4317),
                                                 ("agent", 8765)])
        self.assertIn("127.0.0.1", rows[0][2])
        self.assertEqual(rows[-1][4]["CODESPACE_NAME"], "example")
        self.assertEqual(rows[-1][4]["OPENAI_API_KEY"], "unused")
        self.assertNotIn("GITHUB_TOKEN", rows[-1][4])
        for env in [configure.call_args.kwargs["env"], *(r[4] for r in rows[:-1])]:
            self.assertFalse({"OPENAI_API_KEY", "GITHUB_TOKEN"} & env.keys())

    def test_project_secret_overrides_shared_key(self):
        env = {"TABLET_DEV_OPENAI_API_KEY": "project", "OPENAI_API_KEY": "other"}
        with patch.dict(os.environ, env, clear=True), patch.object(services, "start") as start, \
                patch.object(subprocess, "run"):
            services.boot(self.base / "data")
        self.assertEqual(start.call_args.args[4]["OPENAI_API_KEY"], "project")
        self.assertNotIn("TABLET_DEV_OPENAI_API_KEY", start.call_args.args[4])
        for call in start.call_args_list[:2]:
            self.assertFalse(set(env) & call.args[4].keys())

    def test_mock_boot_needs_no_secret(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(services, "start") as start, \
                patch.object(subprocess, "run"):
            services.boot(self.base / "data")
        self.assertNotIn("OPENAI_API_KEY", start.call_args.args[4])

    def test_stale_pid_recovery_and_same_process_reuse(self):
        # Exercise real session detachment without launching any cloud processes.
        pidfile = self.base / "demo.json"
        pidfile.write_text(json.dumps([os.getpid(), "stale", "python"]))
        cmd = [sys.executable, "-c", "import time; time.sleep(10)"]
        children = []
        popen = subprocess.Popen

        def spawn(*args, **kwargs):
            child = popen(*args, **kwargs)
            children.append(child)
            self.addCleanup(child.wait)
            self.addCleanup(child.terminate)
            return child

        with patch.object(subprocess, "Popen", spawn):
            for _ in range(2):
                services.start("demo", 0, cmd, lambda: True, services.BASE_ENV)
        self.assertEqual(len(children), 1)
        self.assertEqual(json.loads(pidfile.read_text())[0], children[0].pid)
        self.assertEqual(os.getsid(children[0].pid), children[0].pid)

    def test_unrelated_listener_is_not_reused(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            with self.assertRaisesRegex(SystemExit, "포트"):
                services.start("other", listener.getsockname()[1], [], lambda: True, {})

    def test_failed_dependency_blocks_next_service(self):
        with patch.object(subprocess, "run"), \
                patch.object(services, "start", side_effect=SystemExit("failed")) as start:
            with self.assertRaises(SystemExit):
                services.boot(self.base / "data")
        self.assertEqual(start.call_count, 1)


if __name__ == "__main__":
    unittest.main()
