"""
Dec 7: progress while a check runs ("GiSuN is checking... 9 of 15 checks done").
run(..., on_progress=fn) reports (0, total) once the plan is known, then one tick per finished check,
and the API job shows {"progress": {"done", "total"}} while it is running.
    python -m unittest tests.test_progress
"""

import threading
import unittest

from gisun import llm
from gisun.pipeline import run
from tests import fake_stats
from tests.test_pipeline import TEXT, FakeModel


class Progress(unittest.TestCase):
    def setUp(self):
        fake_stats.install(self)
        llm.set_backend(FakeModel())

    def tearDown(self):
        llm.set_backend(None)

    def test_counts_every_check_up_to_total(self):
        ticks = []
        r = run(TEXT, mode="no_judge", on_progress=lambda done, total: ticks.append((done, total)))
        total = sum(len(c["criteria"]) for c in r["claims"])
        self.assertGreater(total, 0)
        self.assertEqual(ticks[0], (0, total))       # the plan is known before any check finishes
        self.assertEqual(ticks[-1], (total, total))  # every check counted
        self.assertEqual([d for d, _ in ticks], list(range(total + 1)))  # one step at a time
        self.assertTrue(all(t == total for _, t in ticks))

    def test_result_is_the_same_with_or_without_progress(self):
        plain = run(TEXT, mode="no_judge")
        with_progress = run(TEXT, mode="no_judge", on_progress=lambda d, t: None)
        strip = lambda r: [(c["sentence"], list(c["criteria"]), {k: v["decision"] for k, v in c["criteria"].items()},
                            c["score"]["risk"]) for c in r["claims"]]
        self.assertEqual(strip(plain), strip(with_progress))  # same decisions, same criteria order

    def test_broken_callback_does_not_break_the_check(self):
        def broken(done, total):
            raise RuntimeError("UI went away")
        r = run(TEXT, mode="no_judge", on_progress=broken)
        self.assertTrue(r["claims"])

    def test_api_job_shows_progress_while_running(self):
        from fastapi.testclient import TestClient
        from gisun import api
        from server import app
        seen, release = [], threading.Event()
        real_run = api.run

        def slow_run(*args, on_progress=None, **kwargs):
            def tick(done, total):
                on_progress(done, total)
                if done == 1:
                    release.wait(5)  # hold the job mid-way so the test can poll it
            return real_run(*args, on_progress=tick, **kwargs)

        api.run = slow_run
        try:
            client = TestClient(app)
            job_id = client.post("/pipeline", json={"text": TEXT + " progress-test"}).json()["job_id"]
            for _ in range(200):
                job = client.get(f"/pipeline/{job_id}").json()
                if job.get("progress", {}).get("done") == 1:
                    seen.append(job)
                    break
                threading.Event().wait(0.02)
            release.set()
            self.assertTrue(seen, "never saw the job mid-way")
            self.assertEqual(seen[0]["status"], "running")
            self.assertGreater(seen[0]["progress"]["total"], 1)
            for _ in range(200):
                if client.get(f"/pipeline/{job_id}").json()["status"] != "running":
                    break
                threading.Event().wait(0.02)
            self.assertEqual(client.get(f"/pipeline/{job_id}").json()["status"], "done")
        finally:
            release.set()
            api.run = real_run


if __name__ == "__main__":
    unittest.main()
