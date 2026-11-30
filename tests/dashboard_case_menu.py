"""Selectors shared by dashboard tests for the case row overflow menu."""


def pick_case_action(root, case_id, label):
    root.get_by_role("button", name=f"更多操作 {case_id}", exact=True).click()
    root.get_by_role("menuitem", name=label, exact=True).click()
