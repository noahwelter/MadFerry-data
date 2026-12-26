import json
import os
import unittest
import urllib.error
from unittest.mock import patch

from nichevo_coordinator import titles

SAMPLE = ("Limited trips on Thanksgiving Day (11/26). Schedule changes THIS Monday (11/30). "
          "Go to madferry.com/ferry-schedule for info.")


def answer(detail, kind="general", sure=True):
    return {"detail": detail, "type": kind, "sure": sure}


class CheckTests(unittest.TestCase):
    def titles(self, cases):
        for message, kind, detail, expected in cases:
            with self.subTest(message=message, detail=detail):
                label = titles.check(message, answer(detail, kind))
                self.assertEqual(label and label["title"], expected)
                if label:
                    self.assertEqual(label["title"].split(":")[0], titles.FIRST_PART[label["category"]])
                    self.assertLessEqual(len(label["title"]), titles.MAX_TITLE)

    def test_every_type_uses_the_same_format(self):
        self.titles([
            ("The 3:00 PM trip from Bayfield is cancelled due to high winds.", "cancellation",
             "3:00 PM from Bayfield", "Cancelled: 3:00 PM from Bayfield"),
            ("The 3:00 PM trip from Bayfield is cancelled due to high winds.", "cancellation",
             "3 p.m. trip from Bayfield is cancelled", "Cancelled: 3 p.m. trip from Bayfield"),
            ("All ferry service is suspended until further notice because of ice.", "cancellation",
             "all ferry service until further notice", "Cancelled: All ferry service until further notice"),
            ("There will be no trips after 5:00 PM today.", "cancellation", "no trips after 5:00 PM today",
             "Cancelled: Trips after 5:00 PM today"),
            ("The 5:30 PM from La Pointe is delayed.", "delay", "5:30 PM from La Pointe",
             "Delayed: 5:30 PM from La Pointe"),
            ("Ferries are running about 30 minutes late this morning.", "delay", "About 30 minutes this morning",
             "Delayed: About 30 minutes this morning"),
            ("Ferries are running about 30 minutes late today.", "delay", "Ferries running about 30 minutes late today",
             "Delayed: Ferries about 30 minutes today"),
            (SAMPLE, "schedule_change", "Limited trips on Thanksgiving Day (11/26)",
             "Schedule change: Limited trips on Thanksgiving Day (11/26)"),
            (SAMPLE, "schedule_change", "Schedule changes THIS Monday (11/30)", "Schedule change: THIS Monday (11/30)"),
            ("Vehicles cannot board because of low water.", "service_disruption", "Vehicles cannot board",
             "Service alert: Vehicles cannot board"),
            ("Ferry service has resumed. Thank you!", "general", "Ferry service has resumed",
             "Update: Ferry service has resumed"),
        ])

    def test_negatives_and_maybes_never_read_as_a_cancellation(self):
        self.titles([
            ("Trips are NOT cancelled today.", "cancellation", "Trips NOT cancelled today",
             "Update: Trips NOT cancelled today"),
            ("Trips are NOT cancelled today.", "cancellation", "Trips today", None),
            ("Trips aren’t cancelled today.", "general", "Trips cancelled today", None),
            ("Trips may be cancelled Friday.", "cancellation", "Trips may be cancelled Friday",
             "Update: Trips may be cancelled Friday"),
            ("Trips may be cancelled Friday.", "cancellation", "Trips Friday", None),
            ("Service has resumed. Earlier trips were cancelled.", "cancellation", "Earlier trips", None),
            ("Service has resumed. Earlier trips were cancelled.", "cancellation", "Service has resumed",
             "Update: Service has resumed"),
            ("Trips limited today.", "delay", "Trips limited today", "Update: Trips limited today"),
            ("There are no schedule changes today.", "schedule_change", "Schedule changes today", None),
        ])

    def test_two_pieces_of_news_or_a_risky_detail_say_see_details(self):
        both = "The 3:00 PM trip is cancelled. The 5:30 PM trip is also cancelled."
        one_runs = "The 3:00 PM trip is cancelled but the 4:30 PM trip will run."
        self.titles([
            (both, "cancellation", "3:00 PM", "Cancelled: See details"),
            (one_runs, "cancellation", "4:30 PM", "Cancelled: See details"),
            (one_runs, "cancellation", "3:00 PM and 4:30 PM", "Cancelled: See details"),
            ("The 3:00 PM and 5:30 PM trips are cancelled.", "cancellation", "3:00 PM", "Cancelled: See details"),
            ("The 3:00 PM and 5:30 PM trips are cancelled.", "cancellation", "3:00 PM and 5:30 PM",
             "Cancelled: 3:00 PM and 5:30 PM"),
            ("The 3:00 PM trip Friday is cancelled.", "cancellation", "3:00 PM", "Cancelled: See details"),
            ("The 3:00 PM trip from Bayfield is cancelled.", "cancellation", "3:00 PM", "Cancelled: See details"),
            ("Service is suspended until 3:00 PM.", "cancellation", "Service 3:00 PM", "Cancelled: See details"),
            ("Trips are cancelled.", "cancellation", "", "Cancelled: See details"),
            ("Trips are cancelled.", "cancellation", None, "Cancelled: See details"),
        ])

    def test_invented_or_mixed_up_details_are_never_shown(self):
        see = "Schedule change: See details"
        self.titles([
            (SAMPLE, "schedule_change", "Limited trips on Friday", see),
            (SAMPLE, "schedule_change", "Limited trips on Thanksgiving Day (11/27)", see),
            (SAMPLE, "schedule_change", "Limited trips Monday (11/30)", see),
            (SAMPLE, "general", "Free rides", None),
            ("The 3:00 PM and 4:30 AM trips are cancelled.", "cancellation", "3:00 AM and 4:30 PM",
             "Cancelled: See details"),
            (SAMPLE, "schedule_change", "Go to madferry.com/ferry-schedule", see),
            ("Call 715-747-2051 <b>now</b>", "general", "Call 715-747-2051", None),
            ("Call 715-747-2051 <b>now</b>", "general", "<b>now</b>", None),
            ("Trips limited " + "very " * 20, "general", "Trips limited " + "very " * 20, None),
        ])

    def test_malformed_answers_are_rejected(self):
        for value in (None, [], {}, answer("Limited trips", sure=False), answer("Limited trips", sure="true"),
                      answer("Limited trips", "party"), answer("Limited trips", ["general"]), answer(7)):
            with self.subTest(value=value):
                self.assertIsNone(titles.check(SAMPLE, value))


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
                self.assertEqual(titles.describe(SAMPLE), (None, "ai_error RuntimeError, RuntimeError"))
            refused = RuntimeError("secret body")
            refused.__cause__ = urllib.error.HTTPError("https://x", 429, "secret", {}, None)
            with patch.object(titles.extract, "_chat", side_effect=refused):
                self.assertEqual(titles.describe(SAMPLE), (None, "ai_error 429, 429"))
            with patch.object(titles.extract, "_chat",
                              side_effect=[refused, answer("Ferry", "schedule_change")]) as chat:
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
                              return_value=answer("Limited trips on Thanksgiving Day (11/26)", "schedule_change")) as chat:
                label, reason = titles.describe(SAMPLE)
        self.assertEqual((label["title"], reason),
                         ("Schedule change: Limited trips on Thanksgiving Day (11/26)", "ok"))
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
