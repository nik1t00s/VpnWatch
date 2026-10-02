from datetime import datetime, timedelta
import pytest
from vpnwatch.core import MonitorState

def test_outage_starts_on_first_failure(monkeypatch):
    monkeypatch.setattr("vpnwatch.core.tls_probe",lambda *a:None)
    state=MonitorState(targets=["example.com"],fail_threshold=2)
    assert state.tick()[1] is None
    first=state._first_failure
    assert state.tick()[1]=="down"
    assert state.outages[0].start==first
    monkeypatch.setattr("vpnwatch.core.tls_probe",lambda *a:12)
    latency,event,outage=state.tick()
    assert event=="up" and outage.end is not None
    assert state._first_failure is None

@pytest.mark.parametrize("kwargs",[{"targets":[]},{"interval_sec":0},{"timeout_sec":-1},{"fail_threshold":0}])
def test_invalid_monitor_settings_are_rejected(kwargs):
    with pytest.raises(ValueError): MonitorState(**kwargs)
