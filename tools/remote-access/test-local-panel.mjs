import {test} from 'node:test';
import assert from 'node:assert/strict';
import {isLoopbackPanelRequest} from './local-panel.mjs';

// 面板能改 provider 状态，访问闸门是这次改动里最该被反复验证的部分。
// 这里只测纯函数；HTTP 行为由 test-local-panel.mjs 起真实服务器验证。

function req(remoteAddress, host) {
  return {socket: {remoteAddress}, headers: {host}};
}

test('isLoopbackPanelRequest 接受真正的本机访问', () => {
  assert.equal(isLoopbackPanelRequest(req('127.0.0.1', '127.0.0.1:18772')), true);
  assert.equal(isLoopbackPanelRequest(req('::1', '127.0.0.1:18772')), true);
  assert.equal(isLoopbackPanelRequest(req('::ffff:127.0.0.1', '127.0.0.1:18772')), true);
  assert.equal(isLoopbackPanelRequest(req('127.0.0.1', 'localhost:18772')), true);
  assert.equal(isLoopbackPanelRequest(req('::1', '[::1]:18772')), true);
});

test('isLoopbackPanelRequest 挡住隧道转发进来的请求（关键用例）', () => {
  // frpc 从本机连 127.0.0.1，源地址同样是回环；
  // 但隧道请求带的是公网域名 Host，必须在这一条被拒。
  assert.equal(
    isLoopbackPanelRequest(req('127.0.0.1', 'www.r4cc18daz.nyat.app:12451')),
    false,
  );
  assert.equal(isLoopbackPanelRequest(req('::1', 'www.r4cc18daz.nyat.app')), false);
});

test('isLoopbackPanelRequest 挡住外部地址', () => {
  assert.equal(isLoopbackPanelRequest(req('192.168.1.50', '127.0.0.1:18772')), false);
  assert.equal(isLoopbackPanelRequest(req('10.129.88.190', '127.0.0.1:18772')), false);
  assert.equal(isLoopbackPanelRequest(req('2408:8459::1', '127.0.0.1:18772')), false);
  assert.equal(isLoopbackPanelRequest(req('', '127.0.0.1:18772')), false);
});

test('isLoopbackPanelRequest 挡住伪造 Host 的近似值', () => {
  // 常见绕过尝试：前后缀混淆
  assert.equal(isLoopbackPanelRequest(req('127.0.0.1', '127.0.0.1.evil.com:18772')), false);
  assert.equal(isLoopbackPanelRequest(req('127.0.0.1', 'localhost.evil.com')), false);
  assert.equal(isLoopbackPanelRequest(req('127.0.0.1', 'notlocalhost')), false);
  assert.equal(isLoopbackPanelRequest(req('127.0.0.1', '')), false);
  assert.equal(isLoopbackPanelRequest(req('127.0.0.1', undefined)), false);
});

test('isLoopbackPanelRequest 挡住 127.0.0.2 这类非标准回环别名', () => {
  // 整个 127/8 在 Linux 上都是回环，但 Windows 只绑 127.0.0.1。
  // 我们的服务也只听 127.0.0.1，所以其它地址不该被当作合法。
  assert.equal(isLoopbackPanelRequest(req('127.0.0.2', '127.0.0.1:18772')), false);
});
