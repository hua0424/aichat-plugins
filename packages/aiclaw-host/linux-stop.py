"""Internal Linux pidfd helper for the local reconcile --stop command."""
import json
import os
import signal
import sys
from pathlib import Path


def stop():
    request = json.load(sys.stdin)
    unit = request["unit"]
    sid = unit["pid"]
    if sid <= 1 or Path("/proc/sys/kernel/random/boot_id").read_text().strip() != unit["bootId"]:
        raise ValueError("boot mismatch")
    handles = []
    for member in request["live"]:
        pid = member["pid"]
        if pid <= 1 or (pid != sid and member["parent"] != sid):
            raise ValueError("unverified parent")
        handle = os.pidfd_open(pid)
        # Revalidate after pinning, so exit/reuse cannot redirect the signal.
        stat = Path(f"/proc/{pid}/stat").read_bytes().rsplit(b") ", 1)[1].split()
        if stat[19].decode() != member["start"] or int(stat[2]) != sid or int(stat[3]) != sid:
            raise ValueError("identity changed")
        handles.append(handle)
    for handle in handles:
        signal.pidfd_send_signal(handle, signal.SIGKILL)


if __name__ == "__main__":
    stop()
