def diff_minutes(created_at, reviewed_at):
    """The fixture uses HH:MM values within one day."""
    start_h, start_m = map(int, created_at.split(":"))
    end_h, end_m = map(int, reviewed_at.split(":"))
    return (end_h - start_h) * 60 + end_m - start_m


def calculate_review_time(created_at, reviews):
    first_review = min(
        reviews,
        key=lambda r: r["time"]
    )
    return diff_minutes(created_at, first_review["time"])
