// 本地轻量验证：使用 HBuilderX TypeScript 编译器转译 ai-assistant.uts 与相关 uvue 页面 setup，
// 在隔离 uni/网络桩下校验「食光机器人」首页入口、图标搜索入口、对话框内场景选择/会话隔离、
// SSE 错误事件与 HTTP 非 2xx 错误解析，以及消息设置页图标映射与开关计数。不依赖模拟器或后端。
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('D:/HBuilderX/plugins/compile-typescript/node_modules/typescript/lib/typescript.js');
const { loadSetup } = require('./setup-harness.cjs');

const root = path.resolve(__dirname, '..');
const p = (...parts) => path.join(root, ...parts);

// 统一 stub uni 全局对象，覆盖读缓存、写缓存、提示、弹窗、跳转与 uni.request 可控桩。
const toasts = [];
const modals = [];
const navigation = [];
const storage = {};
let uniRequestStub = null;
global.uni = {
    getSystemInfoSync: () => ({ statusBarHeight: 24 }),
    getWindowInfo: () => ({ statusBarHeight: 24 }),
    showToast: (opt) => toasts.push(opt.title),
    showModal: (opt) => { modals.push(opt); if (opt.success) opt.success({ confirm: true }); },
    navigateTo: (opt) => navigation.push(opt.url),
    navigateBack: () => {},
    reLaunch: () => {},
    getStorageSync: (key) => (key in storage ? storage[key] : ''),
    setStorageSync: (key, value) => { storage[key] = value; },
    removeStorageSync: (key) => { delete storage[key]; },
    request: (options) => uniRequestStub(options)
};

let httpMock = null;
function mockRequire(name) {
    if (name.endsWith('http.uts')) return httpMock;
    if (name.endsWith('json.uts')) return jsonModule;
    if (name.endsWith('config.uts')) return { API_BASE_URL: 'http://test.local/api' };
    if (name.endsWith('storage.uts')) return { getAccessToken: () => 'token-abc' };
    throw new Error('unexpected api require: ' + name);
}

const httpCalls = [];
let nextHttpResult = { ok: true, message: '', code: 'COMMON_000', data: null, statusCode: 200 };
httpMock = {
    httpGet: (url, auth) => { httpCalls.push(['GET', url, auth]); return Promise.resolve(nextHttpResult); },
    httpPost: (url, body, auth) => { httpCalls.push(['POST', url, body, auth]); return Promise.resolve(nextHttpResult); },
    httpPut: (url, body, auth) => { httpCalls.push(['PUT', url, body, auth]); return Promise.resolve(nextHttpResult); },
    httpDelete: (url, auth) => { httpCalls.push(['DELETE', url, auth]); return Promise.resolve(nextHttpResult); }
};

function transpileEval(sourcePath, req) {
    const source = fs.readFileSync(sourcePath, 'utf8');
    const sf = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true);
    assert.equal(sf.parseDiagnostics.length, 0, sourcePath + ' 语法解析失败');
    const output = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
    }).outputText;
    const mod = { exports: {} };
    new Function('require', 'module', 'exports', output)(req, mod, mod.exports);
    return mod.exports;
}

const jsonModule = transpileEval(p('common/json.uts'), mockRequire);
const api = transpileEval(p('api/ai-assistant.uts'), mockRequire);

function extractSetup(file) {
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/<script setup lang="uts">([\s\S]*?)<\/script>/);
    assert.ok(m, file + ' 缺少 script setup');
    const sf = ts.createSourceFile('s.ts', m[1], ts.ScriptTarget.Latest, true);
    assert.equal(sf.parseDiagnostics.length, 0, file + ' script 语法错误');
    return m[1];
}

/** 把字符串编码成 Uint8Array，用于模拟 SSE 字节流分片。 */
function utf8Bytes(text) {
    return Array.from(new TextEncoder().encode(text));
}

/** 创建一个受控 uni.request 桩：返回 pushText/finishHttp/failNet 供测试手动驱动分片与回调。 */
function makeControlledRequest() {
    const control = {};
    uniRequestStub = (options) => {
        control.options = options;
        let chunkCb = null;
        return {
            onChunkReceived: (cb) => {
                chunkCb = cb;
                control.pushBytes = (u8) => { const copy = new Uint8Array(u8.length); copy.set(u8); cb({ data: copy.buffer }); };
                control.push = (str) => control.pushBytes(new Uint8Array(utf8Bytes(str)));
            }
        };
    };
    return control;
}

const flush = () => new Promise(resolve => setImmediate(resolve));

(async () => {
    // 1. 场景白名单与归一化
    assert.equal(api.ASSISTANT_SCENE_OPTIONS.length, 3);
    assert.equal(api.normalizeAssistantScene('poetry'), 'poetry');
    assert.equal(api.normalizeAssistantScene('help_center'), 'help_center');
    assert.equal(api.normalizeAssistantScene('search_intent'), 'assistant');
    assert.equal(api.normalizeAssistantScene('ticket_assist'), 'assistant');
    assert.equal(api.normalizeAssistantScene(''), 'assistant');

    // 2. askAssistant 请求体带归一化 scene
    httpCalls.length = 0;
    await api.askAssistant('红烧肉多少钱', '', 'poetry');
    assert.deepEqual(httpCalls[0], ['POST', '/ai/chat', { message: '红烧肉多少钱', conversationId: null, scene: 'poetry' }, true]);

    // 3. streamAssistant 正常 delta/done（含中文字节跨分片）与 scene 上送
    let ctrl = makeControlledRequest();
    const deltas = [];
    const donePromise = api.streamAssistant('我想吃', 'conv-1', (t) => deltas.push(t), 'assistant');
    const sse = 'event: delta\ndata: {"text":"红"}\n\nevent: delta\ndata: {"text":"烧肉"}\n\nevent: done\ndata: {"answer":"红烧肉不错","conversationId":"conv-1","invocationId":88,"cards":[]}\n\n';
    // 随机切成小段，模拟 UTF-8 多字节被网络分片切开的情况
    const rawBytes = new Uint8Array(utf8Bytes(sse));
    for (let i = 0; i < rawBytes.length; i += 3) ctrl.pushBytes(rawBytes.slice(i, i + 3));
    ctrl.options.success({ statusCode: 200, data: new ArrayBuffer(0) });
    const okAns = await donePromise;
    assert.equal(okAns.answer, '红烧肉不错');
    assert.equal(okAns.invocationId, 88);
    assert.deepEqual(deltas, ['红', '烧肉']);
    assert.equal(ctrl.options.data.scene, 'assistant');
    assert.equal(ctrl.options.data.conversationId, 'conv-1');
    assert.equal(ctrl.options.header.Authorization, 'Bearer token-abc');

    // 4. streamAssistant 收到 SSE error 事件：onError 只回调一次并返回 null，后续 success 不覆盖
    ctrl = makeControlledRequest();
    const errors = [];
    const errPromise = api.streamAssistant('测试', '', () => {}, 'help_center', (m) => errors.push(m));
    ctrl.push('event: error\ndata: {"message":"AI 场景未开启"}\n\n');
    ctrl.options.success({ statusCode: 200, data: new ArrayBuffer(0) });
    assert.equal(await errPromise, null);
    assert.deepEqual(errors, ['AI 场景未开启']);
    assert.equal(ctrl.options.data.scene, 'help_center');

    // 4b. 不传 onError 默认参数时收到 error 事件：同样正常返回 null 不抛异常
    ctrl = makeControlledRequest();
    const noCbPromise = api.streamAssistant('测试', '', () => {}, 'unknown_scene');
    ctrl.push('event: error\ndata: {"message":"失败"}\n\n');
    assert.equal(await noCbPromise, null);
    assert.equal(ctrl.options.data.scene, 'assistant'); // 非法 scene 兜底 assistant

    // 5. streamAssistant 非 2xx 网关响应（ArrayBuffer JSON）：提取 message 且只回调一次
    ctrl = makeControlledRequest();
    const httpErrors = [];
    const httpErrPromise = api.streamAssistant('测试', '', () => {}, 'assistant', (m) => httpErrors.push(m));
    const jsonBytes = new TextEncoder().encode(JSON.stringify({ code: 'AI_429_03', message: '今日配额已用完' })).buffer;
    ctrl.options.success({ statusCode: 429, data: jsonBytes });
    assert.equal(await httpErrPromise, null);
    assert.deepEqual(httpErrors, ['今日配额已用完']);

    // 5b. 助手历史接口：按场景读取会话标识与消息，解析时跳过空正文
    httpCalls.length = 0;
    await api.fetchAssistantHistory('poetry');
    assert.deepEqual(httpCalls[0], ['GET', '/ai/chat/history?scene=poetry', true]);
    await api.fetchAssistantHistory('search_intent');
    assert.deepEqual(httpCalls[1], ['GET', '/ai/chat/history?scene=assistant', true]);
    const parsedHistory = api.parseAssistantHistory({
        ok: true, message: '', statusCode: 200,
        data: { data: { conversationId: 'c-1', messages: [
            { messageUuid: 'u-1', role: 'USER', content: '问一句' },
            { messageUuid: 'a-1', role: 'AI', content: '答一句' },
            { messageUuid: 'x-1', role: 'AI', content: '' }
        ] } }
    });
    assert.equal(parsedHistory.conversationId, 'c-1');
    assert.equal(parsedHistory.messages.length, 2);
    assert.equal(parsedHistory.messages[0].fromUser, true);
    assert.equal(parsedHistory.messages[1].fromUser, false);
    assert.equal(parsedHistory.messages[1].text, '答一句');

    // 6. 助手对话页：对话框内场景切换、各场景会话标识隔离、失败后清理空气泡
    const chatSource = fs.readFileSync(p('pages/assistant/chat.uvue'), 'utf8');
    assert.ok(chatSource.includes('<text class="assistant-title">食光机器人</text>'), '对话页标题应为食光机器人');
    assert.ok(chatSource.includes('v-for="item in sceneOptions"'), '场景选择必须在对话页模板内渲染');
    assert.ok(chatSource.includes('class="assistant-scene-tabs"'), '场景应使用分段胶囊样式');
    assert.ok(chatSource.includes('thumb-up.svg') && chatSource.includes('thumb-down.svg'), '赞踩必须使用拇指 SVG 图标而非文字');
    assert.ok(chatSource.includes("'/pages/assistant/memory'") && chatSource.includes('已保存的偏好不受影响'));
    // 场景双色图标与赞踩图标文件必须真实存在，防止真机破图
    for (const option of api.ASSISTANT_SCENE_OPTIONS) {
        assert.ok(fs.existsSync(p(option.icon.replace(/^\/+/, ''))), '场景图标缺失: ' + option.icon);
        assert.ok(fs.existsSync(p(option.iconActive.replace(/^\/+/, ''))), '场景选中图标缺失: ' + option.iconActive);
    }
    for (const icon of ['thumb-up.svg', 'thumb-up-active.svg', 'thumb-down.svg', 'thumb-down-active.svg']) {
        assert.ok(fs.existsSync(p('static/assistant/' + icon)), '赞踩图标缺失: ' + icon);
    }

    const chatCalls = [];
    let nextStreamBehavior = null; // { answer, errorMessage }
    const historyByScene = {};
    const chatApiMock = {
        ASSISTANT_SCENE_OPTIONS: api.ASSISTANT_SCENE_OPTIONS,
        normalizeAssistantScene: api.normalizeAssistantScene,
        fetchAssistantHistory: (scene) => {
            const history = historyByScene[scene] || { conversationId: '', messages: [] };
            return Promise.resolve({ ok: true, message: '', data: { data: history } });
        },
        parseAssistantHistory: api.parseAssistantHistory,
        streamAssistant: async (question, convId, onText, scene, onError) => {
            chatCalls.push({ question, convId, scene });
            if (nextStreamBehavior.errorMessage) { onError(nextStreamBehavior.errorMessage); return null; }
            onText(nextStreamBehavior.answer.answer.slice(0, 2));
            return nextStreamBehavior.answer;
        },
        submitAssistantFeedback: () => Promise.resolve({ ok: true }),
        clearAssistantHistory: () => Promise.resolve({ ok: true, message: '' })
    };
    const chatVm = loadSetup(extractSetup(p('pages/assistant/chat.uvue')), (name) => {
        if (name.includes('ai-assistant.uts')) return chatApiMock;
        return {};
    }).create();

    nextStreamBehavior = { answer: { answer: '推荐红烧肉', conversationId: 'conv-assistant-1', invocationId: 1, cards: [] } };
    chatVm.draft = '推荐个菜';
    await chatVm.send();
    assert.equal(chatVm.messages.length, 2);
    assert.equal(chatVm.messages[1].text, '推荐红烧肉');
    // 赞踩：点击赞后本地选中态更新为 1
    await chatVm.rate(chatVm.messages[1].id, 1);
    assert.equal(chatVm.messages[1].rating, 1);

    chatVm.selectScene('poetry');
    assert.equal(chatVm.activeScene, 'poetry');
    assert.equal(chatVm.currentPlaceholder(), '输入诗句、诗题或作者');
    nextStreamBehavior = { answer: { answer: '李白静夜思', conversationId: 'conv-poetry-1', invocationId: 2, cards: [] } };
    chatVm.draft = '举头望明月';
    await chatVm.send();
    // 切到古诗后不能用点餐的 conversationId（后端按 conversationId 复用会话，混用会串上下文）
    assert.equal(chatCalls[1].scene, 'poetry');
    assert.equal(chatCalls[1].convId, '');

    chatVm.selectScene('assistant');
    chatVm.draft = '再来一个';
    nextStreamBehavior = { answer: { answer: '继续推荐', conversationId: 'conv-assistant-1', invocationId: 3, cards: [] } };
    await chatVm.send();
    // 切回点餐场景能找回原会话标识，模型上下文延续
    assert.equal(chatCalls[2].convId, 'conv-assistant-1');
    assert.equal(storage.assistant_last_scene, 'assistant');

    // 非法场景编码本地收敛，不发起新请求
    chatVm.selectScene('search_intent');
    assert.equal(chatVm.activeScene, 'assistant');

    // 服务端报错（如场景未开放）：空白的回答气泡被移除，错误文案展示且问题草稿恢复
    nextStreamBehavior = { answer: null, errorMessage: 'AI 场景未开启' };
    chatVm.selectScene('help_center');
    chatVm.draft = '怎么开发票';
    await chatVm.send();
    assert.equal(chatVm.messages.length, 7); // 原本 6 条 + 新增 1 条用户消息，空白助手气泡已移除
    assert.equal(chatVm.errorText, 'AI 场景未开启');
    assert.equal(chatVm.draft, '怎么开发票');
    assert.equal(chatVm.messages[chatVm.messages.length - 1].text, '怎么开发票');

    // 清空历史：服务端成功后本地各场景会话缓存一并清空
    await chatVm.doClearHistory();
    assert.equal(chatVm.messages.length, 0);
    chatVm.selectScene('assistant');
    chatVm.draft = '重新聊';
    nextStreamBehavior = { answer: { answer: '好的', conversationId: 'conv-new', invocationId: 4, cards: [] } };
    await chatVm.send();
    assert.equal(chatCalls[chatCalls.length - 1].convId, '');

    // 6b. 进入或切换场景时拉取历史：回填气泡并恢复会话标识续聊
    historyByScene['poetry'] = {
        conversationId: 'conv-poetry-old',
        messages: [
            { messageUuid: 'u-p1', role: 'USER', content: '举头望明月' },
            { messageUuid: 'a-p1', role: 'AI', content: '低头思故乡' }
        ]
    };
    chatVm.selectScene('poetry');
    await flush();
    assert.equal(chatVm.messages.length, 2, '切换场景应回填该场景历史消息');
    assert.equal(chatVm.messages[0].text, '举头望明月');
    assert.equal(chatVm.messages[0].fromUser, true);
    assert.equal(chatVm.messages[1].fromUser, false);
    chatVm.draft = '下一句';
    nextStreamBehavior = { answer: { answer: '疑是地上霜', conversationId: 'conv-poetry-old', invocationId: 5, cards: [] } };
    await chatVm.send();
    assert.equal(chatCalls[chatCalls.length - 1].convId, 'conv-poetry-old', '历史回填后应恢复该场景会话标识续接上下文');

    // 7. 首页：食光机器人入口与搜索图标入口按角色放行与跳转
    const homeText = fs.readFileSync(p('pages/home/home.uvue'), 'utf8');
    assert.ok(homeText.includes('class="assistant-fab"'), '首页必须有食光机器人悬浮球入口');
    assert.ok(homeText.includes('class="hero-search-btn"'), '首页搜索应改为图标按钮');
    assert.ok(!homeText.includes('class="search-entry"'), '首页旧的伪输入框应已移除');
    assert.ok(!homeText.includes('class="assistant-entry"'), '首页列表内卡片入口应已移除，改为悬浮球');
    assert.ok(homeText.includes('src="/static/assistant/robot.svg"'));
    assert.ok(homeText.includes('src="/static/assistant/search.svg"'), '首页搜索图标必须使用真实 SVG 图标');
    assert.ok(fs.existsSync(p('static/assistant/search.svg')), '搜索图标文件缺失');
    assert.ok(!homeText.includes('hero-search-handle'), '搜索图标不得再依赖 CSS 拼装手柄');
    assert.ok(homeText.includes('class="recommendation-panel"') && homeText.includes('class="recommendation-legend">猜你想吃<'), '推荐区应为图例式边框，标题「猜你想吃」压在左上角框线上');
    assert.ok(homeText.includes('recommendation-legend-line-short') && homeText.includes('recommendation-legend-line"'), '顶部框线需从标题两侧穿过');
    assert.ok(!homeText.includes('今天想吃什么') && !homeText.includes('精选菜品'), '旧推荐标题与精选菜品文案应已移除');
    assert.ok(homeText.includes('@touchstart="onFabTouchStart"') && homeText.includes('@touchmove="onFabTouchMove"'), '食光机器人悬浮球必须支持拖动');
    assert.ok(homeText.includes(':style="fabStyle()"'), '悬浮球位置需由拖动坐标控制');
    const navList = [];
    const homeVm = loadSetup(extractSetup(p('pages/home/home.uvue')), (name) => {
        if (name.includes('store/notifications')) return { startNotificationSession() {} };
        if (name.includes('store/auth')) return { isLoggedIn: () => true, currentUser: () => ({ userUuid: 'u1', roleCode: 'CUSTOMER' }) };
        return {};
    }).create();
    // 覆盖跳转记录与角色状态做行为断言
    const originalNav = global.uni.navigateTo;
    global.uni.navigateTo = (opt) => navList.push(opt.url);
    homeVm.roleCode = 'CUSTOMER';
    homeVm.openAssistant();
    homeVm.openSearch();
    assert.deepEqual(navList, ['/pages/assistant/chat', '/pages/search/search']);
    homeVm.roleCode = 'STALL_MANAGER';
    homeVm.openAssistant();
    homeVm.openSearch();
    assert.equal(navList.length, 2, '非学生角色不应触发食光机器人或搜索跳转');
    global.uni.navigateTo = originalNav;

    // 8. 我的页：旧「点餐助手」入口已移除，保留帮助与反馈
    const mineText = fs.readFileSync(p('pages/mine/mine.uvue'), 'utf8');
    assert.ok(!mineText.includes('openAssistant') && !mineText.includes('>点餐助手<'), '我的页不应残留旧点餐助手入口');
    assert.ok(mineText.includes('帮助与反馈'));

    // 8b. 消息页：列表过滤 AI 会话（助手历史改由助手页按场景拉取），不再因 orderId=0 整页报「商家会话暂时不可用」
    const listText = fs.readFileSync(p('pages/notifications/list.uvue'), 'utf8');
    assert.ok(listText.includes("row.conversationType == 'AI') continue"), '消息中心列表必须过滤 AI 助手会话');
    assert.ok(!listText.includes('今天想吃什么'));

    // 9. 消息设置页：图标映射文件真实存在、开启计数与保存联动角标、保存中防并发
    const prefSource = fs.readFileSync(p('pages/notifications/preferences.uvue'), 'utf8');
    assert.ok(prefSource.includes("@import '../../styles/account.css';"), '消息设置页必须显式导入 account.css 骨架样式，否则返回键与白卡片塌陷');
    assert.ok(prefSource.includes('已开启 {{ enabledCount() }} / {{ items.length }} 项'));
    let badgeRefreshed = 0;
    let putCount = 0;
    const prefApiMock = {
        fetchNotificationPreferences: () => Promise.resolve({
            ok: true, message: '', data: {
                data: [
                    { category: 'ORDER', label: '订单状态通知', description: '支付、制作、待取货等订单状态变化', enabled: true },
                    { category: 'CHAT', label: '商家聊天提醒', description: '商家发来新消息时显示未读红点', enabled: false },
                    { category: 'COUPON', label: '优惠券到期提醒', description: '优惠券到期前的使用提醒', enabled: true }
                ]
            }
        }),
        updateNotificationPreference: null, // 下方按最新列表生成确定性响应
        parseNotificationPreferences: (res) => res.data.data
    };
    prefApiMock.updateNotificationPreference = async (category, enabled) => {
        putCount++;
        const base = prefApiMock._lastItems || [];
        return { ok: true, message: '', data: { data: base.map((it) => it.category == category ? { ...it, enabled } : it) } };
    };
    const prefVm = loadSetup(extractSetup(p('pages/notifications/preferences.uvue')), (name) => {
        if (name.includes('api/notifications.uts')) return prefApiMock;
        if (name.includes('common/feedback.uts')) return { toast: (t) => toasts.push(t) };
        if (name.includes('store/auth.uts')) return { currentUser: () => ({ userUuid: 'u1' }) };
        if (name.includes('store/notifications.uts')) return { refreshNotificationCount: () => { badgeRefreshed++; } };
        return {};
    }).create();
    prefVm.$hooks.onPageShow();
    await flush();
    prefApiMock._lastItems = prefVm.items.slice();
    assert.equal(prefVm.items.length, 3);
    assert.equal(prefVm.enabledCount(), 2);
    // 校验图标与配色函数对 5 类及未知分类都返回已存在的本地 SVG
    const cats = ['ORDER', 'SUPPORT', 'COUPON', 'CHAT', 'REVIEW', 'FUTURE_CAT'];
    for (const c of cats) {
        const icon = prefVm.categoryIcon(c);
        assert.ok(icon.startsWith('/static/notifications/'));
        assert.ok(fs.existsSync(p(icon.replace(/^\/+/, ''))), '图标文件不存在: ' + icon);
        assert.ok(prefVm.categoryIconClass(c).startsWith('pref-icon-'));
    }
    // 切换 CHAT 开启，计数变 3 且角标刷新一次；重复并发点击被 saving 拦截
    prefApiMock._lastItems = prefVm.items.slice();
    prefVm.toggle(prefVm.items[1]);
    prefVm.toggle(prefVm.items[1]); // 第二个应被 saving 拦截
    await flush();
    assert.equal(putCount, 1);
    assert.equal(prefVm.enabledCount(), 3);
    assert.equal(badgeRefreshed, 1);

    console.log('PASS test-ai-assistant.cjs');
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
