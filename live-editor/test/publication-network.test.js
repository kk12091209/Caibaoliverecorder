import test from 'node:test';
import assert from 'node:assert/strict';
import { publicationNetworkOnline } from '../server/publication-network.js';

test('自动投稿仅在没有可用网络地址时等待，重新接入 LAN、VPN 或 IPv6 后允许重试', () => {
  const interfaces = { loopback:[{internal:true,address:'127.0.0.1'}, {internal:true,address:'::1'}] };
  const online = () => publicationNetworkOnline(() => interfaces);
  assert.equal(online(), false);
  interfaces.ethernet = ['0.0.0.0','::','169.254.23.42','fe80::1234','FEBF::1'].map(address => ({internal:false,address}));
  assert.equal(online(), false);
  for (const usable of ['192.168.1.2', '10.8.0.2', 'fd12::1', '2001:db8::2']) {
    interfaces.network = [{internal:false,address:usable}];
    assert.equal(online(), true);
    delete interfaces.network;
    assert.equal(online(), false);
  }
});

test('系统暂时无法枚举接口时仍允许执行有次数限制的投稿重试', () => {
  assert.equal(publicationNetworkOnline(() => { throw new Error('interfaces unavailable'); }), true);
  assert.equal(publicationNetworkOnline(() => ({})), false);
});
