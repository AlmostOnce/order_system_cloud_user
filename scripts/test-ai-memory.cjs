// 本地轻量验证：使用 HBuilderX 自带 TypeScript 转译 api/ai-memory.uts 与偏好/助手页面 setup，
// 在隔离 uni stub 下验证接口路径、响应解析、灰度未开放降级与「清历史不动偏好」的前端交互契约。
const fs = require('node:fs');
const assert = require('node:assert/strict');
const ts = require('D:/HBuilderX/plugins/compile-typescript/node_modules/typescript/lib/typescript.js');
const { loadSetup } = require('./setup-harness.cjs');

function transpileModule(sourcePath) {
    const source = fs.readFileSync(sourcePath, 'utf8');
    const sf = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true);
    assert.equal(sf.parseDiagnostics.length, 0, sourcePath + ' 语法解析失败');
    const output = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
    }).outputText;
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', output)(mockRequire, mod, mod.exports);
    return mod.exports;
}

let httpMock = null;
function mockRequire(name) {
    if (name.endsWith('http.uts')) return httpMock;
    if (name.endsWith('json.uts')) return jsonModule;
    throw new Error('unexpected require: ' + name);
}

const jsonModule = transpileModule('common/json.uts');

const httpCalls = [];
let nextHttpResult = { ok: true, message: '', code: 'COMMON_000', data: null, statusCode: 200 };
function makeHttpMock() {
    return {
        httpGet: (path, needAuth) => { httpCalls.push(['GET', path, needAuth]); return Promise.resolve(nextHttpResult); },
        httpPost: (path, body, needAuth) => { httpCalls.push(['POST', path, body, needAuth]); return Promise.resolve(nextHttpResult); },
        httpDelete: (path, needAuth) => { httpCalls.push(['DELETE', path, needAuth]); return Promise.resolve(nextHttpResult); }
    };
}
httpMock = makeHttpMock();
const api = transpileModule('api/ai-memory.uts');

const toasts = [];
const modals = [];
const navigation = [];
global.uni = {
    getSystemInfoSync: () => ({ statusBarHeight: 20 }),
    getWindowInfo: () => ({ statusBarHeight: 20 }),
    showToast: (opt) => toasts.push(opt.title),
    showModal: (opt) => { modals.push(opt); if (opt.success) opt.success({ confirm: true }); },
    navigateTo: (opt) => navigation.push(opt.url),
    navigateBack: () => {}
};

function extractSetup(sourcePath) {
    const text = fs.readFileSync(sourcePath, 'utf8');
    const m = text.match(/<script setup lang="uts">([\s\S]*?)<\/script>/);
    assert.ok(m, sourcePath + ' 缺少 script setup');
    assert.equal(ts.createSourceFile('s.ts', m[1], ts.ScriptTarget.Latest, true).parseDiagnostics.length, 0);
    return m[1];
}

const flush = () => new Promise(resolve => setImmediate(resolve));

(async () => {
    // 1. API 路径、方法与请求体契约
    httpCalls.length = 0;
    await api.fetchAiMemories();
    assert.deepEqual(httpCalls[0], ['GET', '/ai/memory', true]);
    await api.addAiMemory('不吃香菜');
    assert.deepEqual(httpCalls[1], ['POST', '/ai/memory', { content: '不吃香菜' }, true]);
    await api.deleteAiMemory(9);
    assert.deepEqual(httpCalls[2], ['DELETE', '/ai/memory/9', true]);
    await api.clearAllAiMemories();
    assert.deepEqual(httpCalls[3], ['DELETE', '/ai/memory', true]);

    // 2. 列表解析：成功取 data 数组，缺字段跳过，失败返回 null（不误判为空列表）；偏好统一永久保存，无过期时间字段
    nextHttpResult = {
        ok: true, message: '', code: 'COMMON_000', statusCode: 200,
        data: { code: 'COMMON_000', message: '操作成功', data: [{ id: 1, content: '不吃香菜' }, { id: 0 }] }
    };
    const parsed = api.parseAiMemories(nextHttpResult);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].content, '不吃香菜');
    assert.equal(parsed[0].expiresAt, undefined, '偏好条目不应再携带过期时间');
    nextHttpResult = { ok: false, message: '服务异常', code: 'COMMON_503', data: null, statusCode: 503 };
    assert.equal(api.parseAiMemories(nextHttpResult), null);

    // 2b. 偏好页文案：统一永久保存，不再展示有效期
    const memorySource = fs.readFileSync('pages/assistant/memory.uvue', 'utf8');
    assert.ok(memorySource.includes('长期有效'), '偏好条目应明确展示长期有效');
    assert.ok(!memorySource.includes('有效期至') && !memorySource.includes('formatDate'), '偏好页不应再出现到期时间文案');

    // 3. 页面交互：加载 → 灰度未开放降级 → 新增成功 → 单删 → 清空全部
    const pageModule = loadSetup(extractSetup('pages/assistant/memory.uvue'), (name) => {
        if (name.includes('ai-memory.uts')) return api;
        if (name.includes('feedback.uts')) return { toast: (t) => toasts.push(t) };
        throw new Error('unresolved page import: ' + name);
    });

    let serverList = [{ id: 1, content: '不吃香菜' }];
    nextHttpResult = { ok: true, message: '', code: 'COMMON_000', data: { code: 'COMMON_000', message: '', data: serverList }, statusCode: 200 };
    const vm = pageModule.create();
    await vm.$hooks.onLoad();
    assert.equal(vm.items.length, 1);
    assert.equal(vm.unavailable, false);

    // 白名单/开关未开启（AI_503_11）：新增切换未开放态，已有列表仍保留可删
    nextHttpResult = { ok: false, message: 'AI 长期记忆功能未开启', code: 'AI_503_11', data: null, statusCode: 503 };
    vm.draft = '不吃辣';
    await vm.addItem();
    assert.equal(vm.unavailable, true);
    assert.equal(vm.items.length, 1);
    assert.equal(vm.draft, '不吃辣'); // 未开放时不应清空用户输入

    // 用户删除遗留条目仍可用
    await vm.$hooks.onLoad();
    serverList = [];
    nextHttpResult = { ok: true, message: '', code: 'COMMON_000', data: { code: 'COMMON_000', message: '', data: [] }, statusCode: 200 };
    vm.removeItem({ id: 1, content: '不吃香菜' });
    await flush();
    assert.equal(vm.items.length, 0);

    // 4. 助手页跳转与清空文案：openMemory 跳偏好页，清空确认文案说明不影响已保存偏好
    const chatSource = extractSetup('pages/assistant/chat.uvue');
    assert.ok(chatSource.includes("'/pages/assistant/memory'"), '助手页必须跳转偏好管理页');
    assert.ok(chatSource.includes('已保存的偏好不受影响'), '清空确认文案需说明偏好保留');
    assert.ok(fs.readFileSync('pages.json', 'utf8').includes('"pages/assistant/memory"'), 'pages.json 未注册偏好页');

    console.log('PASS test-ai-memory.cjs');
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
