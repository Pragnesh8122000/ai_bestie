import http from 'node:http';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { installOutboundGuard, isLoopbackHost, startStatsServer, targetHost } from './guard';

describe('load-test guard', () => {
  it('recognises loopback hosts only', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('api.openai.com')).toBe(false);
    expect(isLoopbackHost('10.0.0.5')).toBe(false);
  });

  it('extracts hosts from provider URLs and Mongo URIs', () => {
    expect(targetHost('http://127.0.0.1:4010/v1')).toBe('127.0.0.1');
    expect(targetHost('https://api.fish.audio')).toBe('api.fish.audio');
    expect(targetHost('mongodb://127.0.0.1:27027/loadtest')).toBe('127.0.0.1');
    expect(targetHost('mongodb://u:p@localhost:1,db.example.com:2/x')).toBe('db.example.com');
    expect(targetHost('mongodb+srv://cluster.mongodb.net/x')).toBe('srv-record');
  });

  it('blocks and counts non-local outbound connections but allows loopback', async () => {
    installOutboundGuard();
    await expect(fetch('https://api.openai.com/v1/models')).rejects.toThrow(/blocked/);
    expect(() => net.connect(443, 'generativelanguage.googleapis.com')).toThrow(/blocked/);
    expect(() => http.get('http://openrouter.ai/')).toThrow(/blocked/);

    const stats = startStatsServer(0);
    await new Promise((r) => stats.once('listening', r));
    const { port } = stats.address() as net.AddressInfo;
    const body = await (await fetch(`http://127.0.0.1:${port}/__loadtest/stats`)).json();
    expect(body.blockedOutbound).toBe(3);
    stats.close();
  });
});
