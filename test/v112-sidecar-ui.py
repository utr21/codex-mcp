"""在隔离数据根测试生产 Codex Live HTTP 和实际 Chromium 入口；不启动模型或 Antigravity。"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[1]
S = importlib.util.spec_from_file_location('helpers', ROOT/'test/capture-live-ui.py')
h=importlib.util.module_from_spec(S);S.loader.exec_module(h)
ORIGIN='aabbccdd-0000-4000-8000-000000000001'
OTHER='bbcceedd-0000-4000-8000-000000000002'
TASK='1'.zfill(32)

def call(base,token,url,body=None,origin=ORIGIN,extra=None):
    headers={'Content-Type':'application/json',**({'x-sidecar-token':token} if token else {}),**(extra or {})}
    url+=('&' if '?' in url else '?')+'scope=conversation&conversation='+origin
    req=urllib.request.Request(base+url, data=json.dumps(body).encode() if body is not None else None, headers=headers)
    try:
        with urllib.request.urlopen(req,timeout=5) as r: return r.status,json.load(r)
    except urllib.error.HTTPError as err: return err.code,json.load(err)

def press(page,label):
    sel="[...document.querySelectorAll('button')].find(b=>b.offsetWidth&&b.textContent==="+json.dumps(label)+")"
    h.until(lambda:page.eval('!!('+sel+')'));page.eval(sel+'.click()')

def wait(page,sel,text):
    h.until(lambda:page.eval('document.querySelector('+json.dumps(sel)+')?.textContent.includes('+json.dumps(text)+')'))

def main(output):
    with tempfile.TemporaryDirectory(prefix='.ui112-production-',dir=ROOT,ignore_cleanup_errors=True) as tmp:
        temp=Path(tmp)
        with h.sidecar(ROOT,temp,'conversations',12) as (base,token):
            # Construct a fixture only in this process' disposable task store. No real CLI or remote model.
            f=temp/'state'/'tasks'/TASK/'revision-000001.json'; task=json.loads(f.read_text(encoding='utf8'))
            project=Path(task['cwd']);project.mkdir(parents=True,exist_ok=True)
            assert project.resolve().is_relative_to(temp.resolve())
            dispatch=task['dispatch']['id']; thread=task['threadId']; turn='ui-test-turn-01'
            task['status']='running';task['dispatch'].pop('settledAt',None);task['dispatch']['boundary']='active'
            task['options']['executionPolicy']={'schemaVersion':1,'entry':'task','values':{'sandbox':'read-only','backend':'app-server'},'sources':{'sandbox':'explicit','backend':'explicit'}}
            task['v112Control']={'dispatchId':dispatch,'threadId':thread,'turnId':turn,'actions':['queue','steer','interrupt'],'requests':[],'receipts':[]}
            f.write_text(json.dumps(task),encoding='utf8')
            cfg='/api/v112/config?task_id='+TASK
            status,first=call(base,token,cfg)
            assert status==200 and first['canWrite'] and first['effective']['values']['backend']=='app-server',str((status,first))
            assert call(base,None,cfg)[0]==401
            assert call(base,token,cfg,origin=OTHER)[0]==404
            change={'task_id':TASK,'scope':'project','values':{'sandbox':'read-only','maxReworks':1},'revision':first['revision']}
            assert call(base,token,'/api/v112/config',change,extra={'Sec-Fetch-Site':'cross-site'})[0]==403
            assert call(base,token,'/api/v112/config',change,origin=OTHER)[0]==404
            sc,saved=call(base,token,'/api/v112/config',change);assert sc==200,str((sc,saved))
            assert json.loads((project/'.codex-mcp.json').read_text(encoding='utf8'))==change['values']
            assert call(base,token,'/api/v112/config',change)[0]==409
            denied=dict(change,values={'maxReworks':1},revision=saved['revision'])
            assert call(base,token,'/api/v112/config',denied)[0]==403
            assert call(base,token,cfg)[1]['layers']['project']==change['values']
            ctl={'task_id':TASK,'action':'steer','request_id':str(uuid.uuid4()),'thread_id':thread,'dispatch_id':dispatch,'turn_id':turn,'instruction':'核对当前轻量样例'}
            for x,expected in [({'turn_id':'ui-test-old-turn'},409),({'dispatch_id':'ui-old-dispatch'},409),({'cwd':'not-accepted'},400)]:
                assert call(base,token,'/api/v112/control',{**ctl,**x})[0]==expected
            assert call(base,token,'/api/v112/control',ctl,origin=OTHER)[0]==404
            sc,ack=call(base,token,'/api/v112/control',ctl)
            assert sc==202 and ack=={'request_id':ctl['request_id'],'state':'queued'},str((sc,ack))
            assert call(base,token,'/api/v112/control',ctl)==(202,ack)
            fs=f.parent
            row=lambda:json.loads(sorted(fs.glob('revision-*.json'))[-1].read_text(encoding='utf8'))
            assert len(row()['v112Control']['requests'])==1
            with h.browser(temp) as page:
                h.open_page(page,base,token,320,'light',ORIGIN,False)
                h.click(page,'#tab-tasks')
                h.until(lambda:page.eval("!!document.querySelector('#taskResults .record > summary')"))
                h.click(page,'#taskResults .record > summary')
                press(page,'任务控制与交接')
                wait(page,'#v112Body','执行后端：app-server')
                h.fill(page,'#v112Body select','steer','change')
                h.fill(page,'#v112Body textarea','UI 亲自登记这一条指令')
                h.click(page,'#v112Body input[type=checkbox]');press(page,'提交操作')
                wait(page,'#v112Note','已登记，等待投递或执行证据')
                reqs=row()['v112Control']['requests']
                assert len(reqs)==2 and reqs[-1]['text']=='UI 亲自登记这一条指令' and reqs[-1]['state']=='queued'
                assert not page.eval("document.querySelector('#v112Note').textContent.includes('已执行')")
                if output:
                    output.mkdir(parents=True,exist_ok=True); page.save(output/'production-sidecar-fixture-queued-320-light.png')
                h.click(page,'#v112Close');h.click(page,'#v112Settings')
                wait(page,'#v112Body','当前配置与来源')
                h.fill(page,'[data-setting=handoff]','true','change');h.click(page,'#v112Body input[type=checkbox]')
                press(page,'保存配置');wait(page,'#v112Note','已回读确认配置')
                assert call(base,token,cfg)[1]['layers']['project']=={**change['values'],'handoff':True}
                h.no_overflow(page);page.size(320,'dark');h.no_overflow(page)
                if output: page.save(output/'production-sidecar-fixture-config-320-dark.png')
                h.click(page,'#v112Close');press(page,'任务控制与交接')
                wait(page,'#v112Body','已登记，待投递')
                assert page.eval("document.querySelector('#v112Body').textContent.includes("+json.dumps(reqs[-1]['id'])+")")
                assert not page.eval("document.querySelector('#v112Body').textContent.includes('UI 亲自登记这一条指令')"),'服务端摘要不暴露原补充指令'
                # Process a receipt, then change turn using the production state-store API in this fixture.
                env={**os.environ,'CODEX_MCP_STATE_DIR':str(temp/'state'),'CODEX_HOME':str(temp/'home')}
                prog="import {finishLiveControl,bindLiveControl} from './scripts/live-control-store.mjs'; const [id,dispatch,request,thread]=process.argv.slice(1); await finishLiveControl(id,dispatch,request,{state:'submitted'});await bindLiveControl(id,dispatch,{threadId:thread,turnId:'ui-test-turn-02',actions:['steer','interrupt']});"
                subprocess.run(['node','--input-type=module','-e',prog,TASK,dispatch,reqs[-1]['id'],thread],cwd=ROOT,env=env,check=True,timeout=15)
                wait(page,'#v112Note','活动轮次或能力已变化')
                press(page,'重新读取任务与回执');wait(page,'#v112Body','已提交，执行未确认')
                assert page.eval("document.querySelector('#v112Body').textContent.includes('模型行为未验证')")
                assert page.eval("!!document.querySelector('#v112Body select') && ![...document.querySelectorAll('#v112Body select option')].some(x=>x.value==='queue')")
                assert len(row()['v112Control']['requests'])==2
                print('PASS: 真实 Windows Sidecar HTTP 与 Chromium：鉴权 401、跨对话 404、跨站 POST 403、配置保存/回读、陈旧 409、未授权沙箱变宽拒绝、控制 202/去重、UI 未夸大执行、同一任务轮次变化失效。未启动真实模型，不属于 L3/L4。')

if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--snapshots',type=Path);main(p.parse_args().snapshots)
