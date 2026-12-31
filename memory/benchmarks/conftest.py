collect_ignore = ["runs"]


def pytest_addoption(parser):
    parser.addoption("--run-live", action="store_true")
    parser.addoption("--hindsight-url")
