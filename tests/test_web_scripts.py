"""前端脚本静态检查（VM 上没有浏览器，能在 CI 里抓的错就别留给用户撞）

起因：阅读页把 `highlight()` 的返回值（命中数，一个 number）当成数组写成了
`marks.push(...highlight(...))`，展开数字直接 TypeError —— 表现是「从检索点进
阅读页」报"加载失败/服务未启动"，而「从书目点进去」正常（那条路径不带 q，
根本不走这行）。日志里 API 全是 200，只有浏览器知道出了什么事。

现在守住两条：
  1. 不许出现 `push(…函数调用)` 这种展开（展开前必须先确认是可迭代对象）
  2. 页面脚本里 `$('#id')` / `getElementById('id')` 引用的 id，必须真的存在于
     该页 HTML 或该脚本自己生成的标记里
"""
import os
import re
import shutil
import subprocess
import tempfile
import unittest

WEB = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'web')
PAGES = ['home.html', 'search.html', 'read.html', 'books.html', 'calendar.html',
         'index.html']
ASSETS = ['assets/ui.js', 'assets/app.js']


def read(rel):
    with open(os.path.join(WEB, rel), encoding='utf-8') as f:
        return f.read()


def strip_comments(body):
    body = re.sub(r'/\*.*?\*/', '', body, flags=re.S)
    return re.sub(r'(?m)^\s*//.*$', '', body)


def inline_scripts(html):
    return re.findall(r'<script[^>]*type="module"[^>]*>(.*?)</script>', html, re.S)


class ScriptTest(unittest.TestCase):
    def all_bodies(self):
        for page in PAGES:
            for s in inline_scripts(read(page)):
                yield page, s
        for asset in ASSETS:
            yield asset, read(asset)

    def test_no_spread_into_push(self):
        pat = re.compile(r'\.push\(\s*\.\.\.\s*[A-Za-z_$][\w$]*\s*\(')
        for src, body in self.all_bodies():
            body = strip_comments(body)
            m = pat.search(body)
            self.assertTrue(m is None,
                            '%s 里 %s 把函数返回值展开进 push，'
                            '返回值必须是数组，否则 TypeError' % (src, m and m.group(0)))

    def test_referenced_ids_exist(self):
        for page in PAGES:
            html = read(page)
            declared = set(re.findall(r'id="([^"]+)"', html))
            body = '\n'.join(inline_scripts(html))
            # 脚本自己拼出来的 id（模板串里）也算存在
            declared |= set(re.findall(r'id=\\?"?([-\w]+)\\?"', body))
            declared |= set(re.findall(r"id=['\"]([-\w]+)['\"]", body))
            refs = set(re.findall(r"\$\(['\"]#([-\w]+)['\"]\)", body))
            refs |= set(re.findall(r"getElementById\(['\"]([-\w]+)['\"]\)", body))
            # app.js 操作的是 index.html 的 DOM，两边都算
            if page == 'index.html':
                appjs = read('assets/app.js')
                refs |= set(re.findall(r"\$\(['\"]#([-\w]+)['\"]\)", appjs))
                declared |= set(re.findall(r'id="([^"]+)"', appjs))
            missing = refs - declared
            self.assertFalse(missing, '%s 引用了不存在的 id: %s' % (page, sorted(missing)))

    def test_pages_load_shared_shell(self):
        """除地图页外都必须挂 ui.css + ui.js，否则会掉出统一设计系统"""
        for page in PAGES:
            html = read(page)
            self.assertIn('ui.css', html, '%s 没挂 ui.css' % page)
            if page == 'index.html':
                # 地图页只挂样式；导航由 index.html 末尾的模块脚本注入
                self.assertIn('ui.js', html, 'index.html 没挂 ui.js（顶栏注入不了）')
            else:
                self.assertIn('ui.js', html, '%s 没挂 ui.js' % page)
                self.assertIn('shell(', html, '%s 没调 shell()，没有统一顶栏页脚' % page)


def modern_node():
    """找一个能解析 ?. / catch{} 的 node；系统那个是 v10，会把好代码报成语法错。"""
    cands = []
    if os.environ.get('NODE_BIN'):
        cands.append(os.environ['NODE_BIN'])
    cands.append('/home/zjz/nongye/.node20/bin/node')
    found = shutil.which('node')
    if found:
        cands.append(found)
    for path in cands:
        try:
            out = subprocess.run([path, '-v'], capture_output=True, text=True, timeout=10).stdout
            major = int(out.strip().lstrip('v').split('.')[0])
        except Exception:
            continue
        if major >= 14:
            return path
    return None


class SyntaxTest(unittest.TestCase):
    """所有前端 JS 必须能通过语法解析。

    起因：提交 3ab918e 把深链代码块插到了 restoreFromHash() 的右花括号**外面**，
    多出一个 `}` —— app.js 整体解析失败，地图页所有交互都不动，而 API 日志全 200、
    截图也看不出区别（Firefox --screenshot 不执行页面 JS）。上面的正则只能抓
    已知形态，括号失衡这类只有解析器知道。
    """

    @classmethod
    def setUpClass(cls):
        cls.node = modern_node()
        if not cls.node:
            raise unittest.SkipTest('没有 node>=14（设 NODE_BIN 指向现代 node）')

    def check_source(self, label, source, module):
        # --check 按扩展名判语言：模块要写成 .mjs
        with tempfile.NamedTemporaryFile('w', suffix='.mjs' if module else '.js',
                                        encoding='utf-8', delete=False) as f:
            f.write(source)
            tmp = f.name
        try:
            r = subprocess.run([self.node, '--check', tmp],
                               capture_output=True, text=True, timeout=30)
            self.assertEqual(r.returncode, 0,
                             '%s 语法不通：%s' % (label, r.stderr.strip()[:400]))
        finally:
            os.unlink(tmp)

    def test_assets_parse(self):
        self.check_source('assets/app.js', read('assets/app.js'), module=False)
        self.check_source('assets/ui.js', read('assets/ui.js'), module=True)

    def test_inline_page_scripts_parse(self):
        for page in PAGES:
            for i, body in enumerate(inline_scripts(read(page))):
                self.check_source('%s 内联脚本#%d' % (page, i), body, module=True)


if __name__ == '__main__':
    unittest.main()
