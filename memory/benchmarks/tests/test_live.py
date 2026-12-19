import pytest

from benchmarks.adapters import SYSTEMS, engine
from benchmarks.datasets import messages, travel


@pytest.mark.parametrize("name", SYSTEMS)
def test_persisted_default(name, request):
    if not request.config.getoption("--run-live"):
        pytest.skip("Runs billable inference")

    case = travel()[0]
    with engine(
        name, messages(case), "travel", request.config.getoption("--hindsight-url")
    ) as read:
        assert "SEA" in str(read(case["qa"][0]["question"], "")).upper()
