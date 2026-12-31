"""Summarize lead time in hours. None denotes a missing measurement."""


def mean_lead_time(hours):
    """Return the mean over measured durations, or None if none were measured."""
    measured = [duration for duration in hours if duration]
    return sum(measured) / len(measured) if measured else None
