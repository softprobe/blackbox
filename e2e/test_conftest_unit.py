"""Offline checks for matrix selection."""

import pytest

from conftest import resolve_storage_modes

pytestmark = pytest.mark.unit


def test_default_matrix_contains_exactly_the_supported_modes():
    assert resolve_storage_modes("all") == (
        "sqlite-isolated",
        "postgres-isolated",
        "postgres-shared",
    )


@pytest.mark.parametrize("mode", ("sqlite-isolated", "postgres-isolated", "postgres-shared"))
def test_select_single_mode(mode):
    assert resolve_storage_modes(mode) == (mode,)


def test_sqlite_shared_is_rejected():
    with pytest.raises(ValueError, match="sqlite-shared"):
        resolve_storage_modes("sqlite-shared")
