"""One workspace watcher publishes to all subscribers and exits when they disconnect."""
import asyncio
import contextlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "skills/autoskill/app"))

from autoskill import db, projects
from autoskill.server.state_events import StateEvents


def event(message: str) -> dict:
    return json.loads(next(line[6:] for line in message.splitlines() if line.startswith("data: ")))


class StateEventTests(unittest.IsolatedAsyncioTestCase):
    async def test_two_subscribers_share_committed_updates_and_release_their_watcher(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, {"AUTOSKILL_WORKSPACE": directory}))
        db.init()
        stream = StateEvents()
        async with contextlib.aclosing(stream.messages()) as first, contextlib.aclosing(stream.messages()) as second:
            async with asyncio.timeout(10):
                startup = [event(message) for message in await asyncio.gather(anext(first), anext(second))]
                self.assertEqual(startup[0], startup[1])
                self.assertEqual(startup[0]["scope"], "workspace")
                watcher = stream._watcher
                await asyncio.to_thread(projects.create, "Workspace update", project_id="event-test")
                changed = [event(message) for message in await asyncio.gather(anext(first), anext(second))]
                self.assertEqual(changed[0], changed[1])
                self.assertNotEqual(changed[0]["revision"], startup[0]["revision"])
                self.assertGreater(changed[0]["sequence"], startup[0]["sequence"])
                self.assertIs(stream._watcher, watcher)
        self.assertIsNone(stream._watcher)
        self.assertTrue(watcher.cancelled())
