"""Runs the examples of the README, so that they stay true."""

from __future__ import annotations

import contextlib
import io
import re
import unittest
from pathlib import Path

from .real import one_server


class Examples(unittest.TestCase):
    def test_the_examples_work(self) -> None:
        text = (Path(__file__).parents[1] / "README.md").read_text()
        examples = re.findall(r"^```python\n(.*?)^```", text, re.M | re.S)
        said = io.StringIO()
        with one_server() as server, contextlib.redirect_stdout(said):
            for example in examples:
                exec(example.replace("127.0.0.1:7171", server.address), {"__name__": "example"})
        self.assertEqual(said.getvalue(), "['CREATED', 'EXCEEDS_CREDITS']\n5000\n51\n")


if __name__ == "__main__":
    unittest.main()
