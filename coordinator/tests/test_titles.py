import json
import os
import unittest
import urllib.error
from unittest.mock import patch

from nichevo_coordinator import titles

SAMPLE = ("Limited trips on Thanksgiving Day (11/26). Schedule changes THIS Monday (11/30). "
          "Go to madferry.com/ferry-schedule for info.")


def answer(title, kind="general", sure=True):
    return {"title": title, "type": kind, "sure": sure}


class CheckTests(unittest.TestCase):
    def test_grounded_titles_are_kept(self):
        for message, title, kind in [
            (SAMPLE, "Limited trips on Thanksgiving Day", "schedule_change"),
            (SAMPLE, "Limited trips on 11/26", "schedule_change"),
            (SAMPLE, "Limited trips on November 26", "schedule_change"),
            ("The 3:00 PM trip is cancelled due to high winds.", "3 p.m. ferry cancelled", "cancellation"),
            ("All ferry cancellations today are due to ice", "Ferry cancelled today", "cancellation"),
            ("Trips are delayed about 30 minutes.", "Trips delayed about 30 minutes", "delay"),
            ("Ferry service has resumed after an earlier cancellation.", "Ferry service resumed", "general"),
            ("Closed November 26th for the holiday.", "Closed Nov 26", "cancellation"),
        ]:
            with self.subTest(title=title):
                self.assertEqual(titles.check(message, answer(title, kind)), {"title": title, "category": kind})

    def test_invented_or_mixed_up_facts_are_rejected(self):
        for message, title in [
            (SAMPLE, "Limited trips on Friday"),
            (SAMPLE, "Limited trips on 11/27"),
            (SAMPLE, "Limited trips Monday"),  # words from two different sentences
            (SAMPLE, "Trips cancelled on Thanksgiving Day"),
            ("The 3:00 PM trip is cancelled and the 4:30 AM trip will run.", "3:00 AM trip cancelled"),
            ("Trips November 26 are limited, normal by December 30.", "Trips limited December 26"),
            ("Trips are not cancelled today.", "Trips cancelled today"),
            ("Trips aren’t cancelled today.", "Trips cancelled today"),
            ("Service has resumed after the 3 PM cancelled trip.", "3 PM trip cancelled"),
            (SAMPLE, "Ferry schedule update"),  # says nothing
        ]:
            with self.subTest(title=title):
                self.assertIsNone(titles.check(message, answer(title)))

    def test_malformed_or_unsafe_answers_are_rejected(self):
        good = "Limited trips on Thanksgiving Day"
        link = "Go to madferry.com or call 715-747-2051 <b>now</b>"
        for message, value in [
            (SAMPLE, None), (SAMPLE, []), (SAMPLE, answer(good, sure=False)), (SAMPLE, answer(good, sure="true")),
            (SAMPLE, answer(good, "party")), (SAMPLE, answer(good, ["general"])), (SAMPLE, answer(7)),
            (SAMPLE, answer("")), (SAMPLE, answer("Limited\ntrips")), ("trips " * 20, answer("trips " * 20)),
            (link, answer("Go to madferry.com")), (link, answer("Call 715-747-2051")), (link, answer("<b>now</b>")),
        ]:
            with self.subTest(value=value):
                self.assertIsNone(titles.check(message, value))

    def test_a_serious_type_needs_support_in_the_message(self):
        for message, title, kind in [
            (SAMPLE, "Limited trips on Thanksgiving Day", "cancellation"),
            ("Trips limited today.", "Trips limited today", "delay"),
            ("Service has resumed. Earlier trips were cancelled.", "Service has resumed", "cancellation"),
        ]:
            with self.subTest(title=title):
                self.assertEqual(titles.check(message, answer(title, kind))["category"], "general")


class DescribeTests(unittest.TestCase):
    def setUp(self):
        for patcher in (patch.object(titles.time, "sleep"),
                        patch.dict(os.environ, {"LLM_MODEL": "", "LLM_BASE_URL": ""})):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_problems_never_raise_or_leak(self):
        with patch.dict(os.environ, {"LLM_API_KEY": ""}):
            self.assertEqual(titles.describe(SAMPLE), (None, "no_key"))
        with patch.dict(os.environ, {"LLM_API_KEY": "k"}):
            with patch.object(titles.extract, "_chat", side_effect=RuntimeError("secret body")):
                self.assertEqual(titles.describe(SAMPLE), (None, "ai_error RuntimeError, RuntimeError, RuntimeError"))
            refused = RuntimeError("secret body")
            refused.__cause__ = urllib.error.HTTPError("https://x", 429, "secret", {}, None)
            with patch.object(titles.extract, "_chat", side_effect=refused):
                self.assertEqual(titles.describe(SAMPLE), (None, "ai_error 429, 429, 429"))
            with patch.object(titles.extract, "_chat",
                              side_effect=[refused, answer("Limited trips")]) as chat:
                self.assertEqual(titles.describe(SAMPLE)[1], "ok")
                self.assertNotEqual(*[call.kwargs["model"] for call in chat.call_args_list])
            with patch.object(titles.extract, "_chat", return_value=answer("Free pizza")):
                self.assertEqual(titles.describe(SAMPLE), (None, "not_usable"))
            with patch.object(titles.extract, "_chat") as chat:
                self.assertEqual(titles.describe("x" * 2001), (None, "not_usable"))
                chat.assert_not_called()

    def test_an_unsure_answer_is_reported(self):
        unsure = answer("Limited trips", sure=False)
        with patch.dict(os.environ, {"LLM_API_KEY": "k"}):
            with patch.object(titles.extract, "_chat", return_value=unsure):
                self.assertEqual(titles.describe(SAMPLE), (None, "unsure"))

    def test_message_is_sent_as_quoted_data_with_a_short_timeout(self):
        with patch.dict(os.environ, {"LLM_API_KEY": "k"}):
            with patch.object(titles.extract, "_chat",
                              return_value=answer("Limited trips on Thanksgiving Day")) as chat:
                label, reason = titles.describe(SAMPLE)
        self.assertEqual((label["title"], reason), ("Limited trips on Thanksgiving Day", "ok"))
        self.assertEqual(json.loads(chat.call_args.args[0][1]["content"]), {"message": SAMPLE})
        self.assertEqual(chat.call_args.kwargs["timeout"], titles.TIMEOUT)


class WebsiteTests(unittest.TestCase):
    def test_text_is_unchanged_and_known_titles_are_reused(self):
        items = [{"text": "Old alert"}, {"text": SAMPLE}, {"text": "Odd"}]
        previous = {"advisories": [{"text": "Old alert", "title": "Old", "category": "delay"}, {"text": "Odd"}]}
        label = {"title": "Limited trips on Thanksgiving Day", "category": "schedule_change"}
        with patch.object(titles, "describe", side_effect=[(label, "ok"), (None, "ai_error")]) as describe:
            result = titles.label_advisories(items, previous, True)
        self.assertEqual(result, [{"text": "Old alert", "title": "Old", "category": "delay"},
                                  {"text": SAMPLE, **label}, {"text": "Odd"}])
        self.assertEqual(describe.call_count, 2)

    def test_without_ai_or_earlier_data_items_pass_through(self):
        with patch.object(titles, "describe") as describe:
            self.assertEqual(titles.label_advisories([{"text": "A"}], None, False), [{"text": "A"}])
        describe.assert_not_called()


if __name__ == "__main__":
    unittest.main()
