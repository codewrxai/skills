"""Runs one agent editor script in a windowless Unreal engine process (headless-unreal-control D9).

The Desktop Client Bridge copies this runner into the job folder and starts
``UnrealEditor-Cmd <project> -run=pythonscript -script=<this file>`` with ``UNREAL_BRIDGE_SCRIPT`` naming the
agent's ``script.py``. The engine's exit code is never the verdict: the bridge reads the last
``BRIDGESCRIPT DONE`` line of the log, ``ok`` or ``failed``, and on failure the ``BRIDGESCRIPT TRACE`` lines
before it carry the traceback.
"""

import os
import runpy
import traceback

import unreal

SCRIPT_PATH_VARIABLE = "UNREAL_BRIDGE_SCRIPT"
"""The environment variable that names the agent's script file."""


def report_failure():
    """Logs the current exception's traceback one line at a time, then the failed marker."""
    for line in traceback.format_exc().splitlines():
        unreal.log_error("BRIDGESCRIPT TRACE " + line)
    unreal.log_error("BRIDGESCRIPT DONE failed")


def main():
    """Runs the agent's script as ``__main__`` and logs the marker line the bridge judges it by."""
    try:
        runpy.run_path(os.environ[SCRIPT_PATH_VARIABLE], run_name="__main__")
    except BaseException:
        report_failure()
        return
    unreal.log("BRIDGESCRIPT DONE ok")


main()
