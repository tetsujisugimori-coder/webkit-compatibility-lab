import unittest

from protocol import Hold, NS
from timing import Budget


def plan():
    return {"ttl_s": 120, "limits_s": {
        "prepare": 90, "outer": 30, "dispatch": 2, "recovery": 25,
        "grace": 2, "guard": 1, "release": 5, "manager": 12,
        "exit": 19, "observer": 18, "consume": 3, "stop": 8,
        "stop_reply": 9, "empty": 21, "save": 23,
    }}


class BudgetBoundaries(unittest.TestCase):
    def test_consume_upper_bound_is_exclusive(self):
        for delta in (-1, 0, 1):
            with self.subTest(delta=delta):
                budget = Budget(plan(), 100 * NS, 101 * NS, 102 * NS)
                if delta < 0:
                    budget.before("consume", 105 * NS + delta)
                else:
                    with self.assertRaises(Hold):
                        budget.before("consume", 105 * NS + delta)

    def test_old_manager_limit_breaks_outer_budget(self):
        candidate = plan()
        candidate["limits_s"]["manager"] = 16
        with self.assertRaises(Hold):
            Budget(candidate, 100 * NS)


if __name__ == "__main__":
    unittest.main()
