"""
Small stdlib-only test for memory.py (no pytest needed).

Run:  .venv\\Scripts\\python.exe test_memory.py

The tests use a temporary database so your real memories are never touched.
It is deleted when the tests finish. The embedding model must already be
cached from the first run; no internet is used here.
"""

import os
import shutil
import tempfile
import unittest

# memory.py reads this at import time - set it BEFORE importing the module.
_TMP_DB = tempfile.mkdtemp(prefix="her_memory_test_")
os.environ["HER_MEMORY_PATH"] = _TMP_DB

import memory  # noqa: E402  (deliberately imported after the env var is set)


class MemoryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Start from a clean store even if a previous run left something behind.
        for mem_id, _, _ in memory.all_memories():
            memory.forget(mem_id)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(_TMP_DB, ignore_errors=True)

    def test_related_topic_is_recalled_in_different_words(self):
        """A memory is found when the question paraphrases the topic."""
        mem_id = memory.remember("My favourite food is biryani.")
        try:
            found = memory.recall("What kind of food do I enjoy?")
            self.assertIn("My favourite food is biryani.", found)

            # build_prompt should carry the same memory into the prompt.
            prompt = memory.build_prompt("What dishes do I love eating?")
            self.assertIn("My favourite food is biryani.", prompt)
            self.assertIn("What dishes do I love eating?", prompt)
        finally:
            memory.forget(mem_id)

    def test_unrelated_question_returns_nothing(self):
        """A question about a different topic must not pull in the memory."""
        mem_id = memory.remember("My favourite food is biryani.")
        try:
            self.assertEqual(memory.recall("What is the capital of France?"), [])
            self.assertEqual(
                memory.build_prompt("What is the capital of France?"),
                "What is the capital of France?",
            )
        finally:
            memory.forget(mem_id)

    def test_forget_removes_the_memory(self):
        """Deleting by id really removes the entry from the store."""
        mem_id = memory.remember("I keep a spare key under the plant.")
        memory.forget(mem_id)
        remaining_ids = [mid for mid, _, _ in memory.all_memories()]
        self.assertNotIn(mem_id, remaining_ids)


if __name__ == "__main__":
    unittest.main(verbosity=2)
