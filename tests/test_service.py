from datetime import datetime,timedelta
import csv
import json
import math
from pathlib import Path
import ssl
import sys
import time
import threading
import pytest

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'backend'))
from worker import Service,validate_preferences,target_parts
from vpnwatch.core import MonitorState,Outage,tls_probe

@pytest.mark.parametrize('target',['https://example.com','a b','bad@site.com','site:0','site:65536','-bad.com','foo/bar',''])
def test_invalid_target(target):
    with pytest.raises(ValueError):target_parts(target)

def test_normalized_preferences():
    result=validate_preferences({'targets':['ПРИМЕР.РФ','example.com:443','example.com']})
    assert result['targets']==['xn--e1afmkfd.xn--p1ai','example.com']

@pytest.mark.parametrize('settings',[{'targets':[]},{'interval_sec':True},{'timeout_sec':30},{'flap_min_count':1},{'notify':'yes'},{'theme':'pink'},{'unknown':1}])
def test_invalid_preferences(settings):
    with pytest.raises(ValueError):validate_preferences(settings)

@pytest.mark.parametrize('value',[math.nan,math.inf,-math.inf])
def test_nonfinite_interval(value):
    with pytest.raises(ValueError):MonitorState(interval_sec=value)

def service(tmp_path,probe=lambda *args:12):
    (tmp_path/'preferences.json').write_text(json.dumps(validate_preferences({'paused':True,'targets':['example.com'],'notify':False,'sound':False})),encoding='utf-8')
    return Service(tmp_path,lambda value:None,probe=probe)

def test_pause_save_reload_and_startup_no_network(tmp_path):
    monitor=service(tmp_path)
    result=monitor.configure({'interval_sec':5,'theme':'dark'})
    assert result['snapshot']['status']=='paused'
    reloaded=Service(tmp_path,lambda value:None,probe=lambda *args:pytest.fail('Should not probe while paused'))
    assert reloaded.preferences['theme']=='dark' and reloaded.preferences['interval_sec']==5
    reloaded.thread.start();reloaded.handle('shutdown',{});reloaded.thread.join(2);assert not reloaded.thread.is_alive()

def test_first_failed_sample_is_warning_and_outage_persisted_on_pause(tmp_path):
    monitor=service(tmp_path);monitor.preferences['paused']=False;monitor.checking=False
    monitor.state.record_probe(None);assert monitor.snapshot()['status']=='warning'
    monitor.state.record_probe(None);assert monitor.snapshot()['status']=='down'
    first=monitor.state.outages[-1].start;monitor.configure({'paused':True})
    assert monitor.snapshot()['status']=='paused'
    rows=list(csv.reader((monitor.logs/'outages.csv').open(encoding='utf-8')))
    assert len(rows)==2 and rows[1][0]==first.strftime('%Y-%m-%d %H:%M:%S')
    assert monitor.state.outages[-1].end

def test_invalid_save_does_not_change_previous_settings(tmp_path):
    monitor=service(tmp_path);before=monitor.preferences_file.read_bytes()
    with pytest.raises(ValueError):monitor.configure({'targets':['https://bad']})
    assert monitor.preferences_file.read_bytes()==before

def test_late_network_result_is_discarded_after_pause(tmp_path):
    started=threading.Event();release=threading.Event()
    def probe(*args):started.set();release.wait(3);return 12
    monitor=service(tmp_path,probe);monitor.configure({'paused':False});monitor.thread.start();assert started.wait(2)
    monitor.configure({'paused':True});release.set();time.sleep(.1)
    assert monitor.snapshot()['stats']['checks']==0 and monitor.snapshot()['status']=='paused'
    monitor.handle('shutdown',{});monitor.thread.join(2)

def test_bounded_memory_keeps_session_totals():
    state=MonitorState(targets=['example.com'],fail_threshold=1)
    for index in range(650):state.record_probe(None);state.record_probe(10)
    assert len(state.outages)==500 and state.archived_outages==150
    assert state.total_ticks==1300 and len(state.samples)==200
    assert state.total_downtime_sec()>=0 and state.longest_outage_sec()>=0
    state=MonitorState(targets=['example.com'])
    for index in range(650):state.record_probe(None);state.record_probe(10)
    assert len(state.glitches)==500 and state.archived_glitches==150

def test_legacy_csv_import_preserves_source_and_reads_history(tmp_path,monkeypatch):
    monkeypatch.setattr("worker.legacy_preferences",lambda:{"interval_sec":5})
    legacy=tmp_path/'legacy';legacy.mkdir();file=legacy/'outages.csv'
    original='Начало,Конец,Длительность (сек)\n2026-01-02 12:00:00,2026-01-02 12:00:03,3.0\n'
    file.write_text(original,encoding='utf-8');profile=tmp_path/'new'
    monitor=Service(profile,lambda value:None,legacy=legacy)
    assert monitor.snapshot()['history'][0]['duration']==3
    assert file.read_text(encoding='utf-8')==original
    second=Service(profile,lambda value:None,legacy=legacy);assert len(second.history)==1

def test_history_skips_corrupt_rows_and_nonfinite_duration(tmp_path):
    monitor=service(tmp_path);monitor.logs.mkdir();(monitor.logs/'outages.csv').write_text('broken\n2026-01-02 12:00:00,,NaN\n2026-01-02 12:00:00,,2.0\n',encoding='utf-8');monitor.read_history()
    assert len(monitor.history)==1

def test_real_local_tls_and_certificate_verification(tmp_path,monkeypatch):
    import socketserver
    from tls_fixture import certificate
    cert,key=certificate(tmp_path);context=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);context.load_cert_chain(cert,key)
    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            try:
                with context.wrap_socket(self.request,server_side=True):pass
            except OSError:pass
    class Server(socketserver.ThreadingTCPServer):daemon_threads=True
    server=Server(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever);thread.start()
    try:
        monkeypatch.setattr('vpnwatch.core._SSL_CONTEXT',ssl.create_default_context(cafile=str(cert)))
        assert tls_probe('localhost',2,server.server_address[1]) is not None
        monkeypatch.setattr('vpnwatch.core._SSL_CONTEXT',ssl.create_default_context())
        assert tls_probe('localhost',2,server.server_address[1]) is None
    finally:server.shutdown();server.server_close();thread.join(2)


def test_invalid_csv_encoding_does_not_crash_startup(tmp_path):
    monitor=service(tmp_path);monitor.logs.mkdir();(monitor.logs/'outages.csv').write_bytes(b'\xff\xfeinvalid')
    monitor.read_history();assert monitor.warning
