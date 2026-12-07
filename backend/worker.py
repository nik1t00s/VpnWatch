"""Bounded background TLS monitor with a JSON-lines desktop API."""
from __future__ import annotations
import argparse
from collections import deque
import csv
from datetime import datetime
import json
import math
import os
from pathlib import Path
import re
import shutil
import sys
import threading
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from vpnwatch.core import MonitorState,DEFAULT_TARGETS,tls_probe,append_outage_csv,append_glitch_csv

DEFAULTS={'targets':DEFAULT_TARGETS,'interval_sec':3,'timeout_sec':3,'flap_min_count':3,'flap_window_min':15,'notify':True,'sound':True,'start_minimized':False,'paused':False,'theme':'light'}

def target_parts(value):
    if not isinstance(value,str) or len(value)>260:raise ValueError('Некорректное имя сайта.')
    value=value.strip().lower().rstrip('.')
    if '/' in value or '@' in value or ' ' in value:raise ValueError('Укажите имя сайта без https:// и пути.')
    parts=value.split(':')
    if len(parts)>2:raise ValueError('Используйте имя сайта и необязательный порт, например example.com:443.')
    host=parts[0].encode('idna').decode('ascii')
    if not host or len(host)>253 or any(not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?',label) for label in host.split('.')):
        raise ValueError('Некорректное имя сайта.')
    try:port=int(parts[1]) if len(parts)==2 else 443
    except ValueError:raise ValueError('Некорректный порт сайта.')
    if not 1<=port<=65535:raise ValueError('Порт должен быть от 1 до 65535.')
    return host,port

def validate_preferences(value):
    if not isinstance(value,dict) or set(value)-set(DEFAULTS):raise ValueError('Неизвестная настройка.')
    settings={**DEFAULTS,**value}
    if not isinstance(settings['targets'],list) or not 1<=len(settings['targets'])<=20:raise ValueError('Добавьте от 1 до 20 сайтов.')
    normalized=[]
    for target in settings['targets']:
        host,port=target_parts(target);name=host if port==443 else f'{host}:{port}'
        if name not in normalized:normalized.append(name)
    settings['targets']=normalized
    for key,low,high in [('interval_sec',1,15),('timeout_sec',1,10),('flap_min_count',2,10),('flap_window_min',5,60)]:
        if type(settings[key]) is not int or not low<=settings[key]<=high:raise ValueError(f'Недопустимое значение: {key}.')
    for key in ['notify','sound','start_minimized','paused']:
        if type(settings[key]) is not bool:raise ValueError('Некорректный переключатель.')
    if settings['theme'] not in ['light','dark']:raise ValueError('Неизвестная тема.')
    return settings

def legacy_preferences():
    if sys.platform!='win32':return {}
    import winreg
    values={}
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,r'Software\VpnWatch\VpnWatch') as key:
            for name in ['targets','interval_sec','notify','sound','start_minimized']:
                try:value=winreg.QueryValueEx(key,name)[0]
                except FileNotFoundError:continue
                if name=='targets':values[name]=[part.strip() for part in str(value).split(',') if part.strip()]
                elif name=='interval_sec':values[name]=int(float(value))
                else:values[name]=str(value).lower() in ['true','1']
    except (FileNotFoundError,ValueError,TypeError):return {}
    return values

class Service:
    def __init__(self,profile:Path,send,legacy:Path|None=None,probe=tls_probe):
        self.profile=profile.resolve();self.logs=self.profile/'logs';self.profile.mkdir(parents=True,exist_ok=True)
        self.send=send;self.probe=probe;self.lock=threading.RLock();self.stop=threading.Event();self.wake=threading.Event()
        self.generation=0;self.revision=0;self.warning='';self.shutdown_requested=False
        self.preferences_file=self.profile/'preferences.json'
        if self.preferences_file.exists():
            try:self.preferences=validate_preferences(json.loads(self.preferences_file.read_text(encoding='utf-8')))
            except (ValueError,OSError) as error:self.preferences=validate_preferences({});self.warning=f'Не удалось прочитать настройки: {error}'
        else:
            try:self.preferences=validate_preferences(legacy_preferences() if legacy else {})
            except ValueError:self.preferences=validate_preferences({})
        if legacy and legacy.is_dir():
            self.logs.mkdir(parents=True,exist_ok=True)
            for name in ['outages.csv','glitches.csv']:
                source=legacy/name;destination=self.logs/name
                if source.is_file() and not destination.exists():shutil.copyfile(source,destination)
        self.history=deque(maxlen=500);self.read_history()
        self.state=MonitorState(targets=list(self.preferences['targets']),interval_sec=self.preferences['interval_sec'],timeout_sec=self.preferences['timeout_sec'],flap_min_count=self.preferences['flap_min_count'],flap_window_sec=self.preferences['flap_window_min']*60)
        self.samples=deque(maxlen=200);self.targets={};self.checking=True;self.last_latency=None;self.last_checked=None;self.last_target=None
        self.thread=threading.Thread(target=self.run,daemon=True)

    def read_history(self):
        entries=[]
        for name,kind in [('outages.csv','outage'),('glitches.csv','glitch')]:
            file=self.logs/name
            if not file.exists():continue
            try:
                with file.open(encoding='utf-8-sig',newline='') as stream:
                    rows=deque(csv.reader(stream),maxlen=500)
                for row in rows:
                    try:
                        start=datetime.strptime(row[0],'%Y-%m-%d %H:%M:%S').isoformat()
                        end=datetime.strptime(row[1],'%Y-%m-%d %H:%M:%S').isoformat() if kind=='outage' and row[1] else None
                        duration=float(row[2]) if kind=='outage' else 0
                        if not math.isfinite(duration) or duration<0:continue
                        entries.append({'type':kind,'start':start,'end':end,'duration':duration})
                    except (ValueError,IndexError):continue
            except (OSError,UnicodeError,csv.Error) as error:self.warning=f'Не удалось прочитать журнал: {error}'
        self.history.extend(sorted(entries,key=lambda item:item['start'])[-500:])

    def snapshot(self):
        with self.lock:
            state=self.state
            status='paused' if self.preferences['paused'] else 'checking' if self.checking else 'down' if state.is_down else 'warning' if state.consecutive_fails else 'up'
            active=state.outages[-1] if state.is_down else None
            return {'generated_at':datetime.now().isoformat(),'revision':self.revision,'status':status,'last_latency':self.last_latency,'last_checked':self.last_checked,'last_target':self.last_target,'session_start':state.session_start.isoformat(),'samples':list(self.samples),'targets':[{'name':name,**self.targets.get(name,{'latency':None,'checked':None,'ok':None})} for name in self.preferences['targets']],'stats':{'success_pct':state.uptime_pct(),'checks':state.total_ticks,'outages':state.archived_outages+len(state.outages),'glitches':state.archived_glitches+len(state.glitches),'downtime':state.total_downtime_sec(),'longest':state.longest_outage_sec()},'active_outage':{'start':active.start.isoformat(),'duration':active.duration_sec} if active else None,'flapping':state.is_flapping(),'history':list(reversed(self.history)),'warning':self.warning}

    def emit(self,event=None):
        with self.lock:self.revision+=1;snapshot=self.snapshot()
        self.send({'event':'snapshot','payload':snapshot,'transition':event})

    def save_outage(self,outage):
        self.history.append({'type':'outage','start':outage.start.isoformat(),'end':outage.end.isoformat() if outage.end else None,'duration':outage.duration_sec})
        try:append_outage_csv(self.logs/'outages.csv',outage)
        except OSError as error:self.warning=f'Не удалось сохранить журнал обрывов: {error}'

    def close_outage(self):
        if self.state.is_down:
            outage=self.state.outages[-1];outage.end=datetime.now();self.save_outage(outage)
        self.state.is_down=False;self.state.consecutive_fails=0;self.state._first_failure=None

    def configure(self,patch):
        with self.lock:
            next_settings=validate_preferences({**self.preferences,**patch})
            temporary=self.preferences_file.with_suffix('.tmp')
            temporary.write_text(json.dumps(next_settings,ensure_ascii=False,indent=2),encoding='utf-8');os.replace(temporary,self.preferences_file)
            timing_changed=self.preferences['interval_sec']!=next_settings['interval_sec']
            changed=any(self.preferences[key]!=next_settings[key] for key in ['targets','timeout_sec','paused'])
            if changed:
                self.generation+=1;self.close_outage();self.checking=True;self.last_latency=None
            if self.preferences['targets']!=next_settings['targets']:self.targets={};self.last_target=None
            self.preferences=next_settings
            self.state.targets=list(next_settings['targets']);self.state.interval_sec=next_settings['interval_sec'];self.state.timeout_sec=next_settings['timeout_sec'];self.state.flap_min_count=next_settings['flap_min_count'];self.state.flap_window_sec=next_settings['flap_window_min']*60
        if changed or timing_changed:self.wake.set()
        self.emit();return self.bootstrap()

    def bootstrap(self):
        with self.lock:return {'preferences':dict(self.preferences),'snapshot':self.snapshot(),'logs_directory':str(self.logs),'bundled':bool(getattr(sys,'frozen',False))}

    def run(self):
        while not self.stop.is_set():
            self.wake.clear()
            with self.lock:
                paused=self.preferences['paused'];generation=self.generation;timeout=self.state.timeout_sec
            if paused:self.wake.wait(1);continue
            latency=None;results=[]
            try:
                for attempt in range(min(2,len(self.state.targets))):
                    with self.lock:
                        if generation!=self.generation or self.stop.is_set():break
                        target=self.state._next_target()
                    host,port=target_parts(target);latency=self.probe(host,timeout,port)
                    if latency is not None and (not math.isfinite(latency) or latency<0):latency=None
                    results.append((target,latency,datetime.now().isoformat()))
                    if latency is not None:break
                with self.lock:
                    if generation!=self.generation or self.stop.is_set():continue
                    for target,value,checked in results:self.targets[target]={'ok':value is not None,'latency':value,'checked':checked}
                    self.last_target=results[-1][0];self.last_checked=results[-1][2];self.last_latency=latency;self.checking=False
                    event,closed=self.state.record_probe(latency)
                    self.samples.append({'at':self.last_checked,'latency':latency,'target':self.last_target})
                    if closed:self.save_outage(closed)
                    if event=='glitch':
                        when=self.state.glitches[-1];self.history.append({'type':'glitch','start':when.isoformat(),'end':None,'duration':0})
                        try:append_glitch_csv(self.logs/'glitches.csv',when)
                        except OSError as error:self.warning=f'Не удалось сохранить журнал сбоев: {error}'
                self.emit(event)
            except Exception as error:
                with self.lock:self.warning=f'Ошибка проверки: {error}'
                self.emit()
            self.wake.wait(self.preferences['interval_sec'])

    def handle(self,method,params):
        if method=='bootstrap':return self.bootstrap()
        if method=='snapshot':return self.snapshot()
        if method=='configure':return self.configure(params)
        if method=='pause':return self.configure({'paused':True})
        if method=='resume':return self.configure({'paused':False})
        if method=='shutdown':
            self.shutdown_requested=True;self.stop.set();self.wake.set()
            with self.lock:self.generation+=1;self.close_outage()
            return True
        raise ValueError('Неизвестная команда.')

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--profile-dir',required=True);parser.add_argument('--legacy-dir');args=parser.parse_args()
    sys.stdin.reconfigure(encoding='utf-8');sys.stdout.reconfigure(encoding='utf-8');writer_lock=threading.Lock()
    def send(value):
        with writer_lock:
            try:print(json.dumps(value,ensure_ascii=False,allow_nan=False),flush=True)
            except (BrokenPipeError,OSError):pass
    service=Service(Path(args.profile_dir),send,Path(args.legacy_dir) if args.legacy_dir else None);service.thread.start()
    try:
        for line in sys.stdin:
            request=None
            try:
                request=json.loads(line);result=service.handle(request['method'],request.get('params') or {});send({'id':request['id'],'result':result})
                if service.shutdown_requested:break
            except Exception as error:send({'id':request.get('id') if isinstance(request,dict) else None,'error':str(error)})
    finally:
        service.handle('shutdown',{});service.thread.join(1)

if __name__=='__main__':main()



