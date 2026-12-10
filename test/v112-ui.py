"""Windows Chromium：实际侧栏资源与 CSP，模拟 1.12 宿主回执；不是 Antigravity 或真实模型验收。"""
import argparse
import importlib.util
import json
from pathlib import Path
import tempfile

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('live_helpers', ROOT / 'test/capture-live-ui.py')
h = importlib.util.module_from_spec(spec)
spec.loader.exec_module(h)
ORIGIN = 'aabbccdd-0000-4000-8000-000000000001'

# 模拟新 HTTP 接口，但读取实际侧栏 HTML、JS、CSS，以及实际按对话筛选的任务行。
BRIDGE = r"""
(() => {
  const actual=fetch.bind(window), origin='aabbccdd-0000-4000-8000-000000000001';
  const data=window.uiTest={posts:[],backend:'app-server',fail:false,version:1,broken:false,receipts:[],
    layers:{global:{model:'gpt-6.2-sol'},project:{handoff:true,maxReworks:1}}};
  const json=(v,code=200)=>new Response(JSON.stringify(v),{status:code,headers:{'Content-Type':'application/json'}});
  window.sidecar={conversationId:origin,fetch:async(path,opts={})=>{
    const url=new URL(path,location.href);
    if(url.pathname.startsWith('/api/v112/')){
      if(!new Headers(opts.headers).get('x-sidecar-token') || url.searchParams.get('scope')!=='conversation' || url.searchParams.get('conversation')!==origin) return json({error:'scope'},403);
      if(opts.method==='POST'){
        const b=JSON.parse(opts.body); data.posts.push({...b,path:url.pathname});
        if(data.fail) throw new Error('fixture: lost receipt');
        if(url.pathname.endsWith('/control')) return json({request_id:b.request_id,state:'queued'});
        if(b.revision!==String(data.version)) return json({error:'配置版本已改变'},409);
        data.layers[b.scope]=b.values; data.version++; return json({recorded:true});
      }
      return json({layers:data.layers,canWrite:!data.broken,revision:String(data.version),
        effective:{entry:'task',values:{model:'gpt-6.2-sol',...data.layers.project},sources:{model:'global',handoff:'project'}}});
    }
    const res=await actual(path,opts);
    if(url.pathname==='/api/task' && res.status===200) {
      const t=await res.json();
      t.v112={policy:{values:{model:'gpt-6.2-sol'},sources:{model:'global'}},
        handoff:{facts:['已检查示例'],pending:['尚无模型证据'],html:'<i>这是纯文字</i>'},
        acceptance:{status:'NOT_RUN',accepted:false,checks:[]},
        control:{backend:data.backend,actions:['queue','steer','interrupt'],turn_id:'fixture-turn',receipts:data.receipts}};
      return json(t);
    }
    return res;
  }};
  window.fetch=window.sidecar.fetch;
})();
"""

def selector_click(page, selector):
    h.until(lambda: page.eval('!!document.querySelector('+json.dumps(selector)+')'))
    h.click(page, selector)

def text_button(page, text):
    expr = "[...document.querySelectorAll('button')].find(x=>x.offsetWidth && x.textContent==="+json.dumps(text)+")"
    h.until(lambda: page.eval('!!('+expr+')'))
    page.eval(expr+'.click()')

def wait_text(page, selector, text):
    try:
        h.until(lambda: page.eval('document.querySelector('+json.dumps(selector)+')?.textContent.includes('+json.dumps(text)+')'))
    except RuntimeError as exc:
        raise AssertionError(str((selector,text,page.eval('document.querySelector('+json.dumps(selector)+')?.textContent'),page.eval('uiTest.posts.length')))) from exc

def exercise(snapshots=None):
    with tempfile.TemporaryDirectory(prefix='.ui112-',dir=ROOT,ignore_cleanup_errors=True) as tmp:
        temp=Path(tmp)
        with h.sidecar(ROOT,temp,'conversations',12) as (origin,token),h.browser(temp) as page:
            page.call('Page.enable')
            page.call('Page.addScriptToEvaluateOnNewDocument',source=BRIDGE)
            h.open_page(page,origin,token,320,'light',ORIGIN,False)
            selector_click(page,'#tab-tasks')
            selector_click(page,'#taskResults .record > summary')
            text_button(page,'任务控制与交接')
            wait_text(page,'#v112Body','没有动态指令回执')
            assert page.eval("uiTest.posts.length===0 && !document.querySelector('#v112Body i')"),'打开界面不应发送或解释 HTML'
            assert page.eval("document.querySelector('#v112Body').textContent.includes('NOT_RUN')")
            assert page.eval("!document.querySelector('#v112Body').textContent.includes('独立验收 · PASS')")
            assert page.eval("!!document.querySelector('#v112Body select')"),page.eval("({hostConversation,showAll, scope:scopeOrigin(), detail:[activeDetail?.origin_conversation_id,activeDetail?.dispatch_id,activeDetail?.thread_id],text:document.querySelector('#v112Body').innerText})")
            h.fill(page,'#v112Body select','steer','change')
            h.fill(page,'#v112Body textarea','只记录受控样例')
            assert page.eval("[...document.querySelectorAll('#v112Body button')].find(x=>x.innerText==='提交操作').disabled")
            selector_click(page,'#v112Body input[type=checkbox]')
            text_button(page,'提交操作')
            wait_text(page,'#v112Note','已登记，等待投递或执行证据')
            assert page.eval("uiTest.posts.length===1 && uiTest.posts[0].action==='steer' && !!uiTest.posts[0].request_id && uiTest.posts[0].turn_id==='fixture-turn' && !!uiTest.posts[0].dispatch_id && !('cwd' in uiTest.posts[0])")
            text_button(page,'重新读取任务与回执')
            wait_text(page,'#v112Body','结果待核查')
            assert page.eval("uiTest.posts.length===1 && !document.querySelector('#v112Body select')")
            page.eval("uiTest.receipts=[{...uiTest.posts[0],state:'delivered'}];uiTest.backend='exec'")
            text_button(page,'重新读取任务与回执')
            wait_text(page,'#v112Body','已投递，执行未确认')
            assert page.eval("[...document.querySelectorAll('#v112Body select option')].map(x=>x.value).join(',')===',queue'")
            h.fill(page,'#v112Body select','queue','change');h.fill(page,'#v112Body textarea','明确选择的排队')
            selector_click(page,'#v112Body input[type=checkbox]')
            page.eval('uiTest.fail=true');text_button(page,'提交操作')
            wait_text(page,'#v112Note','结果未知，不重发')
            text_button(page,'重新读取任务与回执')
            wait_text(page,'#v112Body','结果待核查')
            assert page.eval("uiTest.posts.length===2 && uiTest.posts[1].action==='queue'")
            page.eval('uiTest.fail=false')
            selector_click(page,'#v112Close')
            selector_click(page,'#v112Settings')
            wait_text(page,'#v112Body','当前配置与来源')
            h.fill(page,'[data-setting=effort]','high','change')
            selector_click(page,'#v112Body input[type=checkbox]')
            text_button(page,'保存配置')
            wait_text(page,'#v112Note','已回读确认配置')
            assert page.eval("uiTest.posts.length===3 && uiTest.posts[2].scope==='project' && uiTest.posts[2].revision==='1' && uiTest.posts[2].values.handoff===true && uiTest.posts[2].values.maxReworks===1 && uiTest.posts[2].values.effort==='high' && !('cwd' in uiTest.posts[2])")
            h.no_overflow(page)
            if snapshots:
                snapshots.mkdir(parents=True,exist_ok=True); page.save(snapshots/'fixture-v112-settings-light-320.png')
            page.size(320,'dark');h.no_overflow(page)
            if snapshots: page.save(snapshots/'fixture-v112-settings-dark-320.png')
            selector_click(page,'#v112Close');selector_click(page,'#scopeAll');selector_click(page,'#tab-tasks')
            selector_click(page,'#taskResults .record > summary');text_button(page,'任务控制与交接')
            wait_text(page,'#v112Body','仅当前关联对话可控制其任务')
            assert page.eval("!document.querySelector('#v112Body textarea') && uiTest.posts.length===3")
            print('PASS: 实际侧栏 Chromium，模拟新版宿主回执；主动提交、状态区分、去重锁、跨对话拒绝、配置回读、320px 深浅主题。')

if __name__ == '__main__':
    ap=argparse.ArgumentParser();ap.add_argument('--snapshots',type=Path)
    exercise(ap.parse_args().snapshots)
