import os
import unittest
from unittest import mock

from mcp_server_openrouter_multimodal import launcher


class SpecTests(unittest.TestCase):
    def test_default_pins_own_version(self):
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
            launcher, "_own_version", return_value="1.2.3"
        ):
            self.assertEqual(launcher._npm_spec(), f"{launcher.NPM_PACKAGE}@1.2.3")

    def test_unpinned_when_version_unknown(self):
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
            launcher, "_own_version", return_value=None
        ):
            self.assertEqual(launcher._npm_spec(), launcher.NPM_PACKAGE)

    def test_version_override_beats_own_version(self):
        with mock.patch.dict(os.environ, {"OPENROUTER_MCP_NPM_VERSION": "9.9.9"}, clear=True):
            self.assertEqual(launcher._npm_spec(), f"{launcher.NPM_PACKAGE}@9.9.9")

    def test_spec_override_wins(self):
        env = {"OPENROUTER_MCP_NPM_SPEC": "x.tgz", "OPENROUTER_MCP_NPM_VERSION": "9.9.9"}
        with mock.patch.dict(os.environ, env, clear=True):
            self.assertEqual(launcher._npm_spec(), "x.tgz")

    def test_bunx_args(self):
        self.assertEqual(launcher._bunx_args("pkg@1"), ["pkg@1"])
        self.assertEqual(
            launcher._bunx_args("/a/b.tgz"), ["--package", "/a/b.tgz", launcher.NPM_BIN]
        )


class CallerDirTests(unittest.TestCase):
    def test_sets_unset_dirs(self):
        env = launcher._with_caller_dirs({}, "/work")
        self.assertEqual(env["OPENROUTER_OUTPUT_DIR"], "/work")
        self.assertEqual(env["OPENROUTER_INPUT_DIR"], "/work")

    def test_keeps_explicit_dirs(self):
        env = launcher._with_caller_dirs({"OPENROUTER_OUTPUT_DIR": "/out"}, "/work")
        self.assertEqual(env["OPENROUTER_OUTPUT_DIR"], "/out")
        self.assertEqual(env["OPENROUTER_INPUT_DIR"], "/work")


class MainTests(unittest.TestCase):
    def test_windows_bunx_dispatch(self):
        with mock.patch.object(launcher.os, "name", "nt"), mock.patch.object(
            launcher.shutil, "which", return_value=r"C:\Tools\bunx.EXE"
        ), mock.patch.object(launcher, "_npm_spec", return_value="pkg@1"), mock.patch.object(
            launcher.subprocess, "call", return_value=0
        ) as call:
            with self.assertRaises(SystemExit):
                launcher.main()
        self.assertEqual(call.call_args.args[0], [r"C:\Tools\bunx.exe", "pkg@1"])

    def test_missing_bunx_exits_with_hint(self):
        with mock.patch.object(launcher.shutil, "which", return_value=None), mock.patch(
            "sys.stderr"
        ) as err:
            with self.assertRaises(SystemExit) as cm:
                launcher.main()
        self.assertEqual(cm.exception.code, 1)
        written = "".join(c.args[0] for c in err.write.call_args_list)
        self.assertIn("https://bun.sh", written)

    def test_main_runs_bunx_from_tmp_with_caller_dirs(self):
        with mock.patch.dict(os.environ, {}, clear=True), mock.patch.object(
            launcher.shutil, "which", return_value="/bin/bunx"
        ), mock.patch.object(launcher, "_own_version", return_value="1.2.3"), mock.patch.object(
            launcher.subprocess, "call", return_value=0
        ) as call:
            with self.assertRaises(SystemExit) as cm:
                launcher.main()
        self.assertEqual(cm.exception.code, 0)
        argv = call.call_args.args[0]
        self.assertEqual(argv, ["/bin/bunx", f"{launcher.NPM_PACKAGE}@1.2.3"])
        self.assertEqual(call.call_args.kwargs["env"]["OPENROUTER_OUTPUT_DIR"], os.getcwd())


if __name__ == "__main__":
    unittest.main()
