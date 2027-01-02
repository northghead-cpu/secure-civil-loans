import json
import os
import stat
import sys
import tempfile
import unittest
from datetime import datetime, timezone, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from worker import consume_dispatch_marker, write_dispatch_marker

NOW = datetime(2027, 1, 2, 10, 0, 0, tzinfo=timezone.utc)
REQUEST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
USER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

class DispatchMarkerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="riverbanc-forensics-")
        self.directory = Path(self.temp.name)
        self.path = self.directory / "forensics.request.json"

    def tearDown(self):
        self.temp.cleanup()

    def test_consumes_valid_marker_and_preserves_user_id(self):
        marker = write_dispatch_marker(USER, REQUEST, self.path, NOW)
        self.assertEqual(marker["user_id"], USER)
        self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o640)
        consumed = consume_dispatch_marker(self.path, NOW)
        self.assertEqual(consumed["request_id"], REQUEST)
        self.assertEqual(consumed["user_id"], USER)
        self.assertFalse(self.path.exists())

    def test_rejects_stale_marker_and_removes_it(self):
        self.path.write_text(json.dumps({
            "request_id": REQUEST,
            "user_id": USER,
            "requested_at": (NOW - timedelta(days=2)).isoformat(),
        }))
        with self.assertRaisesRegex(RuntimeError, "Expired dispatch marker"):
            consume_dispatch_marker(self.path, NOW)
        self.assertFalse(self.path.exists())

    def test_rejects_symlink_and_only_removes_the_link(self):
        target = self.directory / "target"
        target.write_text("preserve")
        self.path.symlink_to(target)
        with self.assertRaisesRegex(RuntimeError, "Unsafe dispatch marker"):
            consume_dispatch_marker(self.path, NOW)
        self.assertFalse(self.path.is_symlink())
        self.assertEqual(target.read_text(), "preserve")

    def test_rejects_group_or_world_writable_marker(self):
        write_dispatch_marker(USER, REQUEST, self.path, NOW)
        os.chmod(self.path, 0o666)
        with self.assertRaisesRegex(RuntimeError, "Unsafe dispatch marker"):
            consume_dispatch_marker(self.path, NOW)
        self.assertFalse(self.path.exists())

    def test_coalesces_a_second_wake_without_overwriting_first_event(self):
        write_dispatch_marker(USER, REQUEST, self.path, NOW)
        second = write_dispatch_marker(USER, "cccccccc-cccc-4ccc-8ccc-cccccccccccc", self.path, NOW)
        self.assertNotEqual(second["request_id"], REQUEST)
        self.assertEqual(json.loads(self.path.read_text())["request_id"], REQUEST)

if __name__ == "__main__":
    unittest.main()
