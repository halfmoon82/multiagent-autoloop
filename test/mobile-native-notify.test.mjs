// native-notify 节点边界测试：纯静态校验原生源码的注入名、方法签名与错误行为。
// 2026-12-01 决策（台账 decision-remove-keepalive-20261201 / issue #451）：常驻保活通道移除，
// 通知收敛华为系统推送；原生源码不得再含前台服务/轮询/电池优化引导，桌面角标走华为官方 ContentResolver.call 角标接口（#450，#463 返工）。
// 原生源码由 build-apk.mjs 在授权打包期拷入生成的 android 工程，CI 无 Android SDK，
// 因此这里只校验源码契约（方法名/签名/常量/关键调用），真机行为由验收清单覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const JAVA = 'mobile/app/native/java/cool/autoloop/console/notify';
const PUSH = 'mobile/app/native/java/cool/autoloop/console/push';
const read = name => readFileSync(path.join(ROOT, JAVA, name), 'utf8');

const plugin = read('AutoLoopNotifications.java');
const sources = ['AutoloopNotifyBridge.java', 'NotifyReplyReceiver.java', 'NotifyChannels.java', 'AppVisibility.java'].map(read);
const pushService = readFileSync(path.join(ROOT, PUSH, 'AutoLoopPushService.java'), 'utf8');
const all = [plugin, pushService, ...sources].join('\n');

// 去掉注释后再断言，避免文档性注释里出现关键字造成假阳性。
const code = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const allCode = code(all);

// ---------- 保活通道已移除（issue #451） ----------
test('常驻保活通道移除：无 ForegroundService、无前台服务声明、无电池优化/轮询逻辑', () => {
  assert.ok(!existsSync(path.join(ROOT, JAVA, 'ForegroundService.java')), 'ForegroundService.java 必须删除');
  for (const [name, text] of [['AutoLoopNotifications', plugin], ['AutoloopNotifyBridge', read('AutoloopNotifyBridge.java')], ['NotifyChannels', read('NotifyChannels.java')]]) {
    assert.ok(!/ForegroundService|startForegroundService|startForeground\s*\(/.test(code(text)), `${name} 不得再引用前台服务`);
  }
  assert.ok(!/PowerManager|isIgnoringBatteryOptimizations/.test(allCode), '不得再有电池优化豁免/诊断逻辑');
  assert.ok(!/NoMoTo 在线/.test(allCode), '常驻通知「NoMoTo 在线」必须移除');
  assert.ok(!/CHANNEL_ONLINE|autoloop_online/.test(allCode), '在线渠道必须移除');
  assert.ok(!/\/api\/mobile\/api\/state|\/api\/mobile\/api\/sessions/.test(allCode), '原生不再轮询控制台 API');
});

test('清单：FOREGROUND_SERVICE 权限与 dataSync 服务声明移除；POST_NOTIFICATIONS 保留；新增华为角标权限', () => {
  // 直接断言原始清单（不做标签剥离）：负向断言只匹配「声明形态」，
  // XML 注释里记录的决策出处（不含 android.permission. 前缀与服务标签）不会误伤。
  const manifest = readFileSync(path.join(ROOT, 'mobile/app/native/manifest-additions.xml'), 'utf8');
  assert.ok(!/android\.permission\.FOREGROUND_SERVICE/.test(manifest), 'FOREGROUND_SERVICE* 权限声明必须移除');
  assert.ok(!/foregroundServiceType|notify\.ForegroundService/.test(manifest), '前台服务声明必须移除');
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/, '推送仍需要通知权限');
  assert.match(manifest, /com\.huawei\.android\.launcher\.permission\.CHANGE_BADGE/, '#450：华为桌面角标权限');
  assert.match(manifest, /<receiver[^>]*cool\.autoloop\.console\.notify\.NotifyReplyReceiver/);
  assert.match(manifest, /cool\.autoloop\.console\.push\.AutoLoopPushService/);
});

// ---------- 注入名与顶层限定消息通道（#906） ----------
test('注入 window.AutoloopNotify：移除 addJavascriptInterface，改走 WebMessageListener + isMainFrame 顶层隔离桥', () => {
  const topBridge = readFileSync(path.join(ROOT, 'mobile/app/native/java/cool/autoloop/console/auth/AutoLoopBridge.java'), 'utf8');
  assert.doesNotMatch(code(plugin), /addJavascriptInterface\s*\(/, 'AutoLoopNotifications 不得使用 addJavascriptInterface 暴露给子帧');
  assert.doesNotMatch(code(topBridge), /addJavascriptInterface\s*\(/, 'AutoLoopBridge 不得回退 addJavascriptInterface');
  assert.match(topBridge, /WebViewFeature\.isFeatureSupported\(\s*WebViewFeature\.WEB_MESSAGE_LISTENER\s*\)/);
  assert.match(topBridge, /WebViewFeature\.isFeatureSupported\(\s*WebViewFeature\.DOCUMENT_START_SCRIPT\s*\)/, '须校验 DOCUMENT_START_SCRIPT 以早于 pages/notify.mjs 挂载就位');
  assert.match(topBridge, /WebViewCompat\.addWebMessageListener\s*\(/);
  assert.match(topBridge, /WebViewCompat\.addDocumentStartJavaScript\s*\(/, '须经 addDocumentStartJavaScript 注入 window.AutoloopNotify');
  assert.match(code(topBridge), /if\s*\(\s*!isMainFrame\s*\)\s*return\s*;/);
  assert.match(topBridge, /window\s*!==\s*window\.top/, '文档首脚本须显式拦截非顶层帧执行');
  assert.match(topBridge, /window\.AutoloopNotify\s*=/, '顶层封装的全局名必须是 AutoloopNotify');
});

test('AutoloopNotify 暴露 notify/cancel/onReply/setBadge/setReplyContext，不再暴露 start/stop', () => {
  const bridge = all.match(/@JavascriptInterface[\s\S]*?public\s+[\w<>\[\]]+\s+(\w+)\s*\(/g) || [];
  const names = bridge.map(block => block.match(/public\s+[\w<>\[\]]+\s+(\w+)\s*\(/)[1]);
  for (const method of ['notify', 'cancel', 'onReply', 'setBadge', 'setReplyContext']) {
    assert.ok(names.includes(method), `JS 桥缺少 @JavascriptInterface 方法 ${method}`);
  }
  for (const gone of ['start', 'stop']) {
    assert.ok(!names.includes(gone), `JS 桥不得再暴露 ${gone}（保活已移除）`);
  }
});

test('Capacitor 插件名保持 AutoloopNotifications；保留 setBadge，移除 refresh 轮询入口', () => {
  assert.match(plugin, /@CapacitorPlugin\(name\s*=\s*["']AutoloopNotifications["']\)/);
  assert.match(code(plugin), /public\s+void\s+setBadge\s*\(\s*PluginCall/);
  assert.ok(!/public\s+void\s+refresh\s*\(\s*PluginCall/.test(code(plugin)), 'refresh 即时轮询入口随保活移除');
});

// ---------- 直复上下文（RemoteInput 直复回写所需的基址与令牌） ----------
test('setReplyContext 把设备令牌与基址持久化到通知偏好，供直复回写；空值清除', () => {
  const bridge = code(read('AutoloopNotifyBridge.java'));
  assert.match(bridge, /setReplyContext/);
  assert.match(bridge, /deviceToken/);
  assert.match(bridge, /baseUrl/);
  const receiver = code(read('NotifyReplyReceiver.java'));
  assert.match(receiver, /NotifyChannels\.KEY_BASE_URL|KEY_BASE_URL/);
  assert.match(receiver, /KEY_DEVICE_TOKEN/);
});

// ---------- 系统通知与 RemoteInput 直复（存活场景，onMessageReceived 链路） ----------
test('RemoteInput 直复含选项按钮与文字输入', () => {
  assert.match(allCode, /RemoteInput\.Builder/);
  assert.match(allCode, /addRemoteInput|setRemoteInput/);
  assert.match(allCode, /setChoices/, '选项按钮要作为 choices 下发');
  assert.match(allCode, /PendingIntent/);
  assert.match(allCode, /FLAG_IMMUTABLE|FLAG_UPDATE_CURRENT/);
});

test('直复回调写 POST /api/mobile/cards/:id/answer', () => {
  assert.match(allCode, /\/api\/mobile\/cards\//);
  assert.match(allCode, /\/answer/);
  assert.match(allCode, /setRequestMethod\s*\(\s*["']POST["']\)/);
});

test('待办与节点完成使用独立通知渠道', () => {
  assert.match(allCode, /CHANNEL_TODO\s*=\s*["']autoloop_todo["']/);
  assert.match(allCode, /CHANNEL_NODE_DONE\s*=\s*["']autoloop_node_done["']/);
  assert.match(allCode, /CHANNEL_SESSION\s*=\s*["']autoloop_session["']/);
  assert.match(allCode, /createNotificationChannel\s*\(/);
});

test('同一事项按 kind:id:revision 去重并持久化，进程重启不重复', () => {
  assert.match(allCode, /claimPersistent/);
  assert.match(allCode, /putStringSet|getStringSet/, '去重键需持久化');
});

test('直复失败保留通知并提示，成功后撤销通知', () => {
  assert.match(allCode, /\.cancel\s*\(/, '成功后撤销通知');
  assert.match(all, /直复失败|请重试/, '失败保留通知并提示');
});

// ---------- 华为推送存活链路：onMessageReceived 自发本地通知 ----------
test('AutoLoopPushService.onMessageReceived：解析 data 载荷、去重、按 kind 发本地通知', () => {
  const service = code(pushService);
  assert.match(service, /extends\s+HmsMessageService/);
  assert.match(service, /onMessageReceived\s*\(/, '存活场景必须覆写 onMessageReceived');
  assert.match(service, /getData\s*\(/, '从 data 消息取载荷');
  assert.match(service, /claimPersistent/, '与 H5 本地通知共用持久化去重键');
  assert.match(service, /postDescriptor/, '复用 NotifyChannels 的描述符通知（含 RemoteInput 直复）');
  assert.match(service, /shouldPushSession/, '正在看的会话详情不推送');
});

// ---------- 桌面角标（#450）：华为官方 ContentResolver.call 接口 ----------
test('角标 setBadge 走华为官方 ContentResolver.call(change_badge)，待办清零即角标清零', () => {
  const channels = code(read('NotifyChannels.java'));
  assert.match(channels, /setBadge\s*\(/);
  // #463 返工（PR #464 审阅 P1）：CHANGE_BADGE 是权限名不是广播 action；华为官方
  // 《桌面角标开发指导书》的第三方角标接口只有 ContentResolver.call，不存在任何广播 action。
  assert.match(channels, /getContentResolver\(\)\s*\.call\s*\(/, '官方接口：ContentResolver.call');
  assert.match(channels, /content:\/\/com\.huawei\.android\.launcher\.settings\/badge\//, '华为桌面角标 provider URI（官方）');
  assert.match(channels, /["']change_badge["']/, '官方方法名 change_badge');
  assert.match(channels, /putString\(\s*["']package["']/, 'extras：package');
  assert.match(channels, /putString\(\s*["']class["']/, 'extras：class');
  assert.match(channels, /putInt\(\s*["']badgenumber["']/, 'extras：badgenumber');
  assert.ok(!/sendBroadcast\s*\(/.test(channels), '华为无官方角标广播 action，不得再 sendBroadcast（防 #463「测试锁定错误行为」反模式）');
  assert.ok(!/launcher\.action\.CHANGE_BADGE|intent\.action\.SET_BADGE/.test(channels), '权限名/自创 action 不得再当广播 action（防 #463 反模式）');
});

// ---------- 运行时权限 ----------
test('Android 13+ 运行时请求 POST_NOTIFICATIONS', () => {
  assert.match(code(plugin), /POST_NOTIFICATIONS/);
  assert.match(code(plugin), /SDK_INT\s*>=\s*(33|Build\.VERSION_CODES\.TIRAMISU)/);
  assert.match(code(plugin), /requestPermissions/);
});
