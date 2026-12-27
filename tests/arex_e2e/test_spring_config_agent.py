"""Check that the Java agent includes its Spring configuration replay modules."""

from __future__ import annotations

import os
import zipfile
from pathlib import Path

import pytest

# Module-level packages, one per Maven module. Stable across internal refactors.
REQUIRED_PACKAGES = (
    "io/softprobe/inst/config/spring/",  # sp-spring-config: @Value / @PostConstruct forms
    "io/softprobe/inst/config/core/",  # sp-config-core: weaving + replay activation
)


@pytest.mark.jvm_bytecode_only
def test_agent_includes_spring_static_config_replay() -> None:
    agent_jar = Path(os.environ["SP_AGENT_JAR"])
    assert agent_jar.is_file(), f"missing agent jar: {agent_jar}"
    with zipfile.ZipFile(agent_jar) as jar:
        names = jar.namelist()
    missing = [pkg for pkg in REQUIRED_PACKAGES if not any(n.startswith(pkg) for n in names)]
    assert not missing, (
        f"config replay modules not in agent jar: {missing}; "
        "the jar is stale or was built without the sp-instrumentation/config modules"
    )
