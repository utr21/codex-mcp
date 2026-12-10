"""Capture and validate a real Codex Live Sidecar using disposable data and Chromium."""

import argparse
import base64
import contextlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.request
import uuid

import websocket

ROOT = Path(__file__).resolve().parents[1]
THREAD = '01969d35-2a00-7123-abcd-000000000001'
DECISION_TASK = str(3).zfill(32)


def until(read, timeout=8):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            result = read()
            if result:
                return result
        except (OSError, ValueError):
            pass
        time.sleep(0.06)
    raise RuntimeError('等待浏览器或 Sidecar 超时')


@contextlib.contextmanager
def running(args, **options):
    with subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options) as proc:
        try:
            yield proc
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)


def chromium():
    candidates = [os.getenv('CODEX_LIVE_CHROME'), shutil.which('chrome'), shutil.which('chromium'),
                  'C:/Program Files/Google/Chrome/Application/chrome.exe',
                  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe']
    return next(path for path in candidates if path and Path(path).is_file())


def fetch(url, headers=None):
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=1) as source:
        return json.load(source)


class Page:
    def __init__(self, connection):
        self.socket = connection
        self.number = 0

    def call(self, method, **params):
        self.number += 1
        self.socket.send(json.dumps(dict(id=self.number, method=method, params=params)))
        for raw in iter(self.socket.recv, ''):
            data = json.loads(raw)
            if data.get('id') == self.number:
                if 'error' in data:
                    raise RuntimeError(data['error'])
                return data.get('result', {})
        raise RuntimeError('浏览器连接已关闭')

    def eval(self, expression):
        result = self.call('Runtime.evaluate', expression=expression, awaitPromise=True, returnByValue=True)
        if 'exceptionDetails' in result:
            raise RuntimeError(result['exceptionDetails'])
        return result['result'].get('value')

    def size(self, width, theme, height=820):
        self.call('Emulation.setDeviceMetricsOverride', width=width, height=height, deviceScaleFactor=1, mobile=False)
        self.call('Emulation.setEmulatedMedia', features=[{'name': 'prefers-color-scheme', 'value': theme}])

    def save(self, file):
        data = self.call('Page.captureScreenshot', format='png', captureBeyondViewport=False)['data']
        file.write_bytes(base64.b64decode(data))


@contextlib.contextmanager
def browser(temp):
    profile = temp / 'chromium'
    args = [chromium(), '--headless=new', '--disable-gpu', '--disable-background-networking',
            '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + str(profile), 'about:blank']
    with running(args) as proc:
        port = until(lambda: (profile / 'DevToolsActivePort').read_text().splitlines())[0]
        endpoint = until(lambda: fetch('http://127.0.0.1:' + port + '/json/list'))[0]['webSocketDebuggerUrl']
        connection = websocket.create_connection(endpoint, timeout=8, suppress_origin=True)
        page = Page(connection)
        try:
            yield page
        finally:
            # Close Chromium via its own protocol so Windows profile locks are released before cleanup.
            try:
                page.call('Browser.close')
            except (OSError, websocket.WebSocketException, RuntimeError):
                pass
            connection.close()
            try:
                proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                pass


@contextlib.contextmanager
def sidecar(root, temp, scenario, amount, fake=None):
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    origin = f'http://127.0.0.1:{port}'
    token = uuid.uuid4().hex
    env = {name: value for name, value in os.environ.items() if not name.startswith(('ANTIGRAVITY_', 'CODEX_'))}
    env.update(CODEX_HOME=str(temp / 'home'), CODEX_MCP_STATE_DIR=str(temp / 'state'),
               CODEX_LIVE_FIXTURE='1', TEMP=str(temp), TMP=str(temp), TMPDIR=str(temp),
               ANTIGRAVITY_SIDECAR_WEB_PORT=str(port), ANTIGRAVITY_SIDECAR_UI_TOKEN=token)
    if fake:
        (temp / 'quota.txt').write_text('37', encoding='utf-8')
        env.update(CODEX_CLI_PATH=str(fake), TEST_CODEX_NODE=shutil.which('node'),
                   TEST_CODEX_SCRIPT=str(ROOT / 'test/fixtures/mock-codex.mjs'),
                   TEST_CODEX_QUOTA=str(temp / 'quota.txt'), TEST_CODEX_TRACE=str(temp / 'rpc.jsonl'),
                   TEST_CODEX_SERVER=str(root / 'scripts/codex-mcp-server.mjs'))
    subprocess.run(['node', str(ROOT / 'test/fixtures/live-dashboard-state.mjs'), scenario, str(amount)],
                   env=env, check=True, timeout=15)
    with running(['node', str(root / 'sidecars/monitor/main.mjs')], env=env):
        until(lambda: fetch(origin + '/healthz'))
        yield origin, token


def fixture_cli(temp):
    if os.name == 'nt':
        exe = temp / 'fake-codex.exe'
        compiler = Path(os.getenv('SystemRoot', 'C:/Windows')) / 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
        subprocess.run([str(compiler), '/nologo', '/out:' + str(exe),
                        str(ROOT / 'test/fixtures/CodexLauncher.cs')], check=True, timeout=15)
    else:
        exe = temp / 'fake-codex'
        exe.write_text('#!/bin/sh\nexec "$TEST_CODEX_NODE" "$TEST_CODEX_SCRIPT" "$@"\n')
        exe.chmod(0o700)
    return exe


def open_page(page, origin, token, width=360, theme='light', conversation=None, global_view=True):
    page.size(width, theme)
    url = origin + '/?token=' + token
    if conversation:
        url += '&conversationId=' + conversation
    page.call('Page.navigate', url=url)
    until(lambda: page.eval("document.readyState === 'complete' && document.body.innerText.includes('查询额度')"))
    if global_view and page.eval("!!document.querySelector('#scopeAll')"):
        click(page, '#scopeAll')


def click(page, selector):
    assert page.eval('!!document.querySelector(' + json.dumps(selector) + ')'), selector
    page.eval('document.querySelector(' + json.dumps(selector) + ').click()')


def fill(page, selector, value, event='input'):
    page.eval(f"""(() => {{
      const el = document.querySelector({json.dumps(selector)});
      el.value = {json.dumps(value)};
      el.dispatchEvent(new Event({json.dumps(event)}, {{bubbles: true}}));
    }})()""")


def no_overflow(page):
    assert page.eval("""(() => {
      const max = innerWidth + 1;
      const ext = ['.shell', '.content', '.panel', '.log', '.record'];
      return document.documentElement.scrollWidth <= max &&
        ext.every(selector => [...document.querySelectorAll(selector)].every(el => !el.getClientRects().length ||
          el.getBoundingClientRect().right <= max && el.getBoundingClientRect().left >= -1));
    })()"""), '窄侧栏页面横向溢出'


def stale_response(page):
    page.eval("""(() => {
      const actual = fetch;
      window.oldSessionRequests = [];
      window.fetch = (url, options) => {
        if (url.startsWith('/api/session-list')) return Promise.resolve(new Response(JSON.stringify({
          sessions:[{id:'A', status:'running', promptPreview:'A'}, {id:'B', status:'completed', promptPreview:'B'}]
        })));
        if (url === '/api/session?id=A') return new Promise(resolve => oldSessionRequests.push(resolve));
        if (url === '/api/session?id=B') return Promise.resolve(new Response(JSON.stringify({
          meta:{id:'B',status:'completed',durationSec:1,promptPreview:'selected B'},
          totalSteps:1,steps:[{idx:1,kind:'command',title:'<b>literal</b>',detail:'detail B',exitCode:'<b>exit</b>'}]
        })));
        return actual(url, options);
      };
      sessionPinned = false;
      selectSession('');
      void refresh();
    })()""")
    until(lambda: page.eval('oldSessionRequests.length > 0'))
    fill(page, '#sessionSelect', 'B', 'change')
    until(lambda: page.eval("document.querySelector('#timeline').textContent.includes('<b>literal</b>')"))
    page.eval("""oldSessionRequests.forEach(resolve => resolve(new Response(JSON.stringify({
      meta:{id:'A',status:'running',promptPreview:'selected A'},
      totalSteps:1,steps:[{idx:1,kind:'command',title:'stale A'}]
    }))))""")
    assert page.eval("""document.querySelector('#metaBox').textContent.includes('selected B') &&
      !document.querySelector('#timeline').textContent.includes('stale A') &&
      !document.querySelector('#timeline b') && !document.querySelector('#timeline').textContent.includes('<b>exit')""")


def exercise(page, origin, token, temp, output):
    open_page(page, origin, token)
    until(lambda: page.eval("document.querySelector('#timeline').children.length >= 12"))
    assert page.eval("document.querySelector('#metaBox .summary-meta span:nth-child(2)').textContent") == 'max'
    click(page, '#metaBox details summary')
    assert page.eval("""document.querySelector('#metaBox details[open] .prompt').textContent ===
        '核对 CSV 导出的字段和测试报告。\\n\\n检查样本输出、运行测试并记录结果。'""")
    click(page, '#metaBox details summary')
    assert not (temp / 'rpc.jsonl').exists(), '打开侧栏触发了额度 RPC'
    for route in ('/api/dashboard', '/api/task?id=' + DECISION_TASK, '/api/session-history?id=' + THREAD):
        try:
            fetch(origin + route)
            raise AssertionError('缺少鉴权 ' + route)
        except urllib.error.HTTPError as error:
            assert error.code == 401
    html = urllib.request.urlopen(origin + '/?token=' + token, timeout=2)
    assert "script-src 'nonce-" in html.headers['Content-Security-Policy']
    html.close()
    runtime_ready = page.eval("!!document.querySelector('#runtimeCacheToggle')")
    if runtime_ready:
        until(lambda: page.eval("document.querySelector('#runtimeCacheToggle').textContent.includes('80.3%')"))
        assert page.eval("document.querySelector('#runtimeCache').hidden && document.querySelector('#runtimeContext').hidden")
        assert page.eval("document.querySelector('#runtimeContextToggle').textContent.includes('64.0%')")
        page.save(output / 'runtime-collapsed-360-light.png')
        click(page, '#runtimeCacheToggle')
        assert page.eval("!document.querySelector('#runtimeCache').hidden && document.querySelector('#runtimeContext').hidden")
        assert page.eval("document.querySelector('#runtimeCache').textContent.includes('缓存写入0')")
        assert page.eval("!document.querySelector('#runtimeCache').textContent.includes('有效容量')")
        click(page, '#runtimeContextToggle')
        assert page.eval("!document.querySelector('#runtimeContext').hidden && !document.querySelector('#runtimeCache').hidden")
        assert page.eval("document.querySelector('#runtimeContext').textContent.includes('有效容量32,000')")
        click(page, '#runtimeCacheToggle')
        assert page.eval("document.querySelector('#runtimeCache').hidden && !document.querySelector('#runtimeContext').hidden")
        page.save(output / 'runtime-context-only-360-light.png')
        click(page, '#runtimeContextToggle')
        click(page, '#runtimeCacheToggle')
        page.save(output / 'runtime-cache-only-360-light.png')
        click(page, '#runtimeContextToggle')
        click(page, '#runtimeTokenToggle')
        click(page, '#runtimePerformanceToggle')
        until(lambda: page.eval("document.querySelector('#runtimeToken').textContent.includes('其中推理150')"))
        until(lambda: page.eval("document.querySelector('#runtimePerformance').textContent.includes('完成通知已发送')"))
        assert page.eval("!/宿主回执缺失|未提供完整|生成速度|未记录|未知/.test(document.querySelector('#runtimeDetails').innerText)")
        for theme in ('light', 'dark'):
            for width in (280, 320, 360, 420, 480, 640):
                page.size(width, theme)
                fill(page, '#theme', theme, 'change')
                no_overflow(page)
                if width in (280, 360, 640):
                    page.save(output / f'runtime-expanded-{width}-{theme}.png')
        click(page, '#refreshBtn')
        assert page.eval("!document.querySelector('#runtimeCache').hidden && !document.querySelector('#runtimeContext').hidden")
        assert not (temp / 'rpc.jsonl').exists(), '模型指标刷新触发了额度 RPC'
        for section in ('Token', 'Cache', 'Context', 'Performance'):
            click(page, '#runtime' + section + 'Toggle')
        page.size(360, 'light')
        fill(page, '#theme', 'light', 'change')
        page.eval("document.querySelector('#content').scrollTop = 0")
        heading_before = page.eval("document.querySelector('.timeline-section h2').getBoundingClientRect().top")
        click(page, '#overviewToggle')
        assert page.eval("document.querySelector('#executionOverview').hidden && document.querySelector('#overviewToggle').textContent === '显示摘要'")
        assert heading_before - page.eval("document.querySelector('.timeline-section h2').getBoundingClientRect().top") > 80
        no_overflow(page)
        page.save(output / 'execution-overview-hidden-360-light.png')
        page.call('Page.reload')
        until(lambda: page.eval("document.querySelector('#executionOverview')?.hidden && !!document.querySelector('#timeline .log')"))
        click(page, '#overviewToggle')
        assert page.eval("!document.querySelector('#executionOverview').hidden && document.querySelector('#overviewToggle').textContent === '隐藏摘要'")
        assert not (temp / 'rpc.jsonl').exists(), '切换或恢复执行摘要触发了额度 RPC'
        for invalid in ('/api/task?id=../invalid&runtime=1', '/api/task?id=' + DECISION_TASK + '&runtime=2'):
            try:
                fetch(origin + invalid, {'x-sidecar-token': token})
                raise AssertionError('非法指标参数 ' + invalid)
            except urllib.error.HTTPError as error:
                assert error.code == 400
    click(page, '#tab-messages')
    fill(page, '#messageTask', str(2).zfill(32), 'change')
    until(lambda: page.eval("document.querySelector('#messageResults').textContent.includes('Codex 提问')"))
    for theme in ('light', 'dark'):
        for width in (280, 320, 360, 420, 480, 640):
            page.size(width, theme)
            fill(page, '#theme', theme, 'change')
            for tab in ('execution', 'tasks', 'messages', 'decisions'):
                click(page, '#tab-' + tab)
                no_overflow(page)
                if width in (280, 360, 640):
                    page.save(output / f'{tab}-{width}-{theme}.png')
    click(page, '#tab-execution')
    click(page, 'button[data-kind="error"]')
    assert page.eval("document.querySelectorAll('#timeline .log.is-error').length > 0")
    click(page, 'button[data-kind="all"]')
    fill(page, '#logSearch', 'HISTORY-NEEDLE')
    until(lambda: page.eval("document.querySelector('#logNotice').textContent.includes('搜索结果 · 1 条') && document.querySelectorAll('#timeline .log').length === 1"))
    click(page, '#timeline details summary')
    click(page, '#timeline details button:last-child')
    until(lambda: page.eval("document.querySelector('#timeline details').textContent.includes('已载入记录')"))
    page.eval("""Object.defineProperty(navigator, 'clipboard', { configurable:true, value:{
      writeText: async value => { window.copied = value; }
    } })""")
    click(page, '#timeline details .btn-row button:nth-child(2)')
    until(lambda: page.eval("window.copied?.includes('HISTORY-NEEDLE')"))
    click(page, '#copyIdBtn')
    until(lambda: page.eval(f"window.copied === '{THREAD}'"))
    fill(page, '#logSearch', '')
    assert page.eval("document.querySelector('#orderBtn').textContent === '最新在前'")
    log_order = "[...document.querySelectorAll('#timeline .log')].map(row => Number(row.dataset.key.split(':')[0]))"
    steps = page.eval(log_order)
    assert len(steps) > 1 and steps == sorted(steps, reverse=True)
    assert page.eval("document.querySelector('#timeline .log-id').textContent") == f'第 {steps[0]} 步'
    click(page, '#orderBtn')
    assert page.eval("document.querySelector('#orderBtn').textContent === '最新在后'")
    assert page.eval(log_order) == steps[::-1]
    page.call('Page.reload')
    until(lambda: page.eval("document.querySelector('#orderBtn')?.textContent === '最新在后'") and page.eval(log_order) == steps[::-1])
    click(page, '#orderBtn')
    assert page.eval("document.querySelector('#orderBtn').textContent === '最新在前'")
    click(page, '#tab-tasks')
    fill(page, '#taskSearch', '选择测试报告')
    until(lambda: page.eval("document.querySelectorAll('#taskResults .task-record').length === 1"))
    click(page, '#taskResults summary')
    until(lambda: page.eval("document.querySelector('#taskResults').textContent.includes('复制处理指令')"))
    fill(page, '#taskSearch', '')
    click(page, '#tab-messages')
    type_input = str(2).zfill(32)
    until(lambda: page.eval(f"[...document.querySelector('#messageTask').options].some(e=>e.value==='{type_input}')"))
    fill(page, '#messageTask', type_input, 'change')
    fill(page, '#messageFilter', 'agy', 'change')
    until(lambda: page.eval("document.querySelector('#messageResults').textContent.includes('Codex 提问')"))
    assert fetch(origin + '/api/task?id=' + type_input, {'x-sidecar-token': token})['messages'][0]['deliveryStatus'] == 'pending'
    click(page, '#tab-decisions')
    click(page, '#decisionResults summary')
    page.save(output / 'decision-expanded-640-dark.png')
    assert page.eval("document.querySelector('#decisionResults .primary').disabled")
    click(page, '#decisionResults input[type="radio"]')
    page.eval("""(() => {
      const previous = fetch;
      window.approvals = 0;
      window.fetch = (url, options) => {
        if (url === '/api/task-gate') {
          approvals++;
          return new Promise((resolve, reject) => setTimeout(() => previous(url, options).then(resolve, reject), 250));
        }
        return previous(url, options);
      };
      const button = document.querySelector('#decisionResults .primary');
      button.click();
      button.click();
    })()""")
    until(lambda: fetch(origin + '/api/task?id=' + DECISION_TASK, {'x-sidecar-token': token})['gates'][0]['status'] == 'approved')
    assert page.eval('approvals === 1')
    click(page, '#queryQuotaBtn')
    until(lambda: page.eval("document.querySelector('#quotaInfo').textContent.includes('本次查询')"))
    assert [json.loads(line)['kind'] for line in (temp / 'rpc.jsonl').read_text().splitlines()
            if json.loads(line)['kind'] == 'quota'] == ['quota']
    (temp / 'quota.txt').write_text('invalid', encoding='utf-8')
    click(page, '#queryQuotaBtn')
    until(lambda: page.eval("document.querySelector('#quotaInfo').textContent.includes('未返回额度')"))
    click(page, '#tab-execution')
    page.eval("""(() => {
      const previous = fetch;
      window.rejectNetwork = true;
      window.fetch = (...args) => rejectNetwork ? Promise.reject(new Error('Fixture offline')) : previous(...args);
      document.querySelector('#refreshBtn').click();
    })()""")
    until(lambda: page.eval("document.querySelector('#connection').textContent.includes('连接中断')"))
    assert page.eval("!!document.querySelector('#timeline .log')")
    page.eval("rejectNetwork = false; document.querySelector('#refreshBtn').click()")
    until(lambda: page.eval("document.querySelector('#connection').textContent.includes('已连接')"))
    stale_response(page)


def reject_gate(page, origin, token):
    open_page(page, origin, token)
    click(page, '#tab-decisions')
    until(lambda: page.eval("!!document.querySelector('#decisionResults summary')"))
    click(page, '#decisionResults summary')
    click(page, '#decisionResults .reject')
    first = str(1).zfill(32)
    until(lambda: fetch(origin + '/api/task?id=' + first, {'x-sidecar-token': token})['gates'][0]['status'] == 'rejected')


def paginate(page, origin, token):
    open_page(page, origin, token)
    click(page, '#tab-tasks')
    until(lambda: page.eval("document.querySelector('#taskPageInfo').textContent.includes('45 个任务')"))
    assert page.eval("document.querySelectorAll('#taskResults .task-record').length === 20")
    first = page.eval("[...document.querySelectorAll('#taskResults .task-record')].map(el=>el.dataset.key)")
    click(page, '#nextTasks')
    until(lambda: page.eval("document.querySelector('#taskPageInfo').textContent.includes('2 / 3')"))
    second = page.eval("[...document.querySelectorAll('#taskResults .task-record')].map(el=>el.dataset.key)")
    assert len(second) == 20 and not (set(first) & set(second))
    click(page, '#nextTasks')
    until(lambda: page.eval("document.querySelector('#taskPageInfo').textContent.includes('3 / 3')"))
    assert page.eval("document.querySelectorAll('#taskResults .task-record').length === 5")
    fill(page, '#taskFilter', 'accepted', 'change')
    until(lambda: page.eval("document.querySelector('#taskPageInfo').textContent.includes('33 个任务')"))
    fill(page, '#taskSearch', str(45).zfill(32))
    until(lambda: page.eval("document.querySelector('#taskPageInfo').textContent.includes('0 个任务')"))


def inspect_logs(page, root, temp, sizes):
    elapsed = {}
    for count in sizes:
        case = temp / f'logs-{count}'
        case.mkdir()
        with sidecar(root, case, 'running', count) as (origin, token):
            start = time.monotonic()
            open_page(page, origin, token)
            until(lambda: page.eval("document.querySelectorAll('#timeline .log').length > 10"))
            elapsed[count] = round(time.monotonic() - start, 3)
            assert page.eval("document.querySelectorAll('#timeline .log').length <= 200")
            fill(page, '#logSearch', 'HISTORY-NEEDLE')
            until(lambda: page.eval("document.querySelector('#logNotice').textContent.includes('1 条')"))
            fill(page, '#logSearch', '')
            page.eval("document.querySelector('#content').scrollTop = 0")
            until(lambda: page.eval("closeToLatest() && following"))
            filepath = next((case / 'home/sessions').glob('*.jsonl'))
            with filepath.open('ab') as log:
                for offset in range(36):
                    item = dict(type='AgentMessage', content=[dict(text=f'持续追加日志 {offset}')])
                    log.write((json.dumps(dict(type='event_msg', timestamp='2026-12-08T12:00:00Z',
                                               payload=dict(type='item_completed', item=item))) + '\n').encode())
            until(lambda: page.eval("document.querySelector('#timeline .log')?.textContent.includes('持续追加日志 35')"))
            assert page.eval("closeToLatest()")
            page.eval("document.querySelector('#content').scrollTop = 100")
            until(lambda: page.eval("!following"))
            with filepath.open('ab') as log:
                log.write(b'{"type":"event_msg","timestamp":"2026-12-08T12:00:00Z","payload":{"type":"item_completed","item":{"type":"AgentMessage","content":[{"text":"arrived while reading"}]}}}\n')
            until(lambda: page.eval("!document.querySelector('#followBtn').hidden"))
            assert page.eval("!document.querySelector('#timeline').textContent.includes('arrived while reading')")
            click(page, '#followBtn')
            until(lambda: page.eval("document.querySelector('#timeline').textContent.includes('arrived while reading')"))
            assert page.eval("closeToLatest()")
    return elapsed


def inspect_conversations(page, origin, token, output):
    a = 'aabbccdd-0000-4000-8000-000000000001'
    b = 'bbcceedd-0000-4000-8000-000000000002'
    c = 'cceeff00-0000-4000-8000-000000000003'
    open_page(page, origin, token, conversation=a, global_view=False)
    click(page, '#tab-execution')
    until(lambda: page.eval("document.querySelector('#timeline').textContent.includes('甲对话协同任务专属执行输出')"))
    assert page.eval("!document.querySelector('#timeline').textContent.includes('乙对话')")
    assert page.eval("document.querySelector('#runtimeTokenToggle').textContent.includes('102')")
    assert page.eval("document.querySelector('#runtimeCacheToggle').textContent.includes('80.0%')")
    assert page.eval("!document.querySelector('#runtimeContextToggle').hidden")
    click(page, '#runtimeCacheToggle')
    assert page.eval("document.querySelector('#runtimeCache').textContent.includes('缓存命中率80.0%')")
    assert page.eval("document.querySelector('#runtimeContext').hidden")
    click(page, '#runtimeCacheToggle')
    click(page, '#runtimeTokenToggle')
    page.save(output / 'conversation-a-execution.png')
    open_page(page, origin, token, width=300, theme='dark', conversation=b, global_view=False)
    until(lambda: page.eval("document.querySelector('#timeline').textContent.includes('乙对话协同任务专属执行输出')"))
    assert page.eval("!document.querySelector('#timeline').textContent.includes('甲对话')")
    assert page.eval("document.querySelector('#runtimeTokenToggle').textContent.includes('103')")
    assert page.eval("document.querySelector('#runtimeCacheToggle').hidden")
    assert page.eval("document.querySelector('#runtimeToken').hidden")
    no_overflow(page)
    page.save(output / 'conversation-b-execution-narrow-dark.png')
    open_page(page, origin, token, conversation=a, global_view=False)
    until(lambda: page.eval("!document.querySelector('#runtimeToken').hidden"))
    click(page, '#tab-tasks')
    until(lambda: page.eval("document.querySelector('#taskResults').textContent.includes('甲对话')"))
    assert page.eval("!document.querySelector('#taskResults').textContent.includes('乙对话')")
    page.save(output / 'conversation-a-tasks.png')
    click(page, '#tab-messages')
    until(lambda: page.eval("document.querySelector('#messageTask').textContent.includes('甲对话')"))
    assert page.eval("!document.querySelector('#messageTask').textContent.includes('乙对话')")
    page.save(output / 'conversation-a-messages.png')
    click(page, '#tab-decisions')
    until(lambda: page.eval("document.querySelector('#decisionResults').textContent.includes('甲对话')"))
    assert page.eval("!document.querySelector('#decisionResults').textContent.includes('乙对话')")
    assert page.eval("document.querySelector('#otherDecisions').textContent.includes('1 项')")
    page.save(output / 'conversation-a-decisions.png')
    click(page, '#otherDecisions')
    until(lambda: page.eval("document.querySelector('#decisionResults').textContent.includes('乙对话')"))
    assert page.eval("document.querySelector('#scopeAll').getAttribute('aria-pressed') === 'true'")
    page.save(output / 'all-conversations-decisions.png')
    open_page(page, origin, token, conversation=c, global_view=False)
    assert page.eval("document.querySelector('#scopeAll').getAttribute('aria-pressed') === 'true'")
    click(page, '#tab-tasks')
    until(lambda: page.eval("document.querySelector('#taskResults').textContent.includes('旧版无归属任务')"))
    assert page.eval("document.querySelector('#taskResults').textContent.includes('未关联对话')")
    page.save(output / 'all-conversations-legacy.png')
    click(page, '#scopeCurrent')
    click(page, '#tab-execution')
    until(lambda: page.eval("document.querySelector('#metaBox').textContent.includes('当前对话暂无 Codex 执行记录')"))
    assert page.eval("!document.querySelector('#timeline .log')")
    page.eval("localStorage.removeItem('codex-live-v190:all-conversations')")
    open_page(page, origin, token, global_view=False)
    click(page, '#scopeCurrent')
    until(lambda: page.eval("document.querySelector('#scopeStatus').textContent === '未取得对话标识'"))
    assert page.eval("!document.querySelector('#timeline .log')")


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument('--plugin', type=Path, default=ROOT)
    cli.add_argument('--output', type=Path, required=True)
    cli.add_argument('--baseline', action='store_true')
    cli.add_argument('--stale-only', action='store_true')
    args = cli.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='codex-live-capture-') as temp:
        temp = Path(temp)
        with browser(temp) as page:
            if args.stale_only:
                isolated = temp / 'stale'
                isolated.mkdir()
                with sidecar(args.plugin.resolve(), isolated, 'running', 12) as (origin, token):
                    open_page(page, origin, token)
                    stale_response(page)
                return
            for i, state in enumerate(('empty', 'running', 'waiting_input', 'waiting_decision',
                                        'quota_paused', 'awaiting_review', 'accepted', 'waiting_retry')):
                temp_dir = temp / f'case-{i}'
                temp_dir.mkdir()
                with sidecar(args.plugin.resolve(), temp_dir, state, 12) as (origin, token):
                    open_page(page, origin, token)
                    if state != 'empty':
                        until(lambda: page.eval("document.body.innerText.includes('Git') || document.body.innerText.includes('CSV')"))
                    page.save(args.output / f'{state}-360-light.png')
            if not args.baseline:
                fixture = fixture_cli(temp)
                interactive = temp / 'interactive'
                interactive.mkdir()
                with sidecar(args.plugin.resolve(), interactive, 'mixed', 65, fixture) as (origin, token):
                    exercise(page, origin, token, interactive, args.output)
                reject = temp / 'reject'
                reject.mkdir()
                with sidecar(args.plugin.resolve(), reject, 'waiting_decision', 12) as (origin, token):
                    reject_gate(page, origin, token)
                pages = temp / 'pages'
                pages.mkdir()
                with sidecar(args.plugin.resolve(), pages, 'many', 12) as (origin, token):
                    paginate(page, origin, token)
                elapsed = inspect_logs(page, args.plugin.resolve(), temp, (100, 1000, 10000))
                scope_case = temp / 'conversation-scopes'
                scope_case.mkdir()
                with sidecar(args.plugin.resolve(), scope_case, 'conversations', 12, fixture) as (origin, token):
                    inspect_conversations(page, origin, token, args.output)
                    assert not (scope_case / 'rpc.jsonl').exists(), '切换对话范围触发了额度 RPC'
                summary = {'layout': 'six widths and two themes across four tabs', 'interaction': 'passed',
                           'historyAndFollow': 'passed', 'conversationScope': 'passed', 'pageReadySeconds': elapsed}
                (args.output / 'browser-results.json').write_text(json.dumps(summary, indent=2), encoding='utf-8')
                print(json.dumps(summary))
        print(f'浏览器截图已保存到 {args.output}')


if __name__ == '__main__':
    main()
