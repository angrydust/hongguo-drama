const crypto = require('node:crypto');

function createProxyManager({
  config,
  getSessions,
  log = () => {},
  schedule = setTimeout,
  cancel = clearTimeout,
}) {
  let activeAuth = null;
  let version = 0;
  let desired = null;
  const sessionProxyConfigs = new WeakMap();

  function matches(authInfo) {
    if (!authInfo?.isProxy || !activeAuth) return false;
    const host = String(authInfo.host || '').replace(/^\[|\]$/g, '').toLowerCase();
    return host === activeAuth.host && Number(authInfo.port) === activeAuth.port;
  }

  async function applyToSession(resolved, sessions = getSessions(), expectedVersion = version) {
    let auth = null;
    let proxy = { mode: resolved.mode === 'direct' ? 'direct' : 'system' };
    if (resolved.mode === 'custom' && resolved.url) {
      const built = config.ruleForSession(resolved);
      if (!built) throw new Error('代理地址无效');
      auth = built.auth;
      proxy = { mode: 'fixed_servers', proxyRules: built.rule };
    }
    // Hash credentials so plaintext proxy passwords are never retained in WeakMap keys.
    const authDigest = auth
      ? crypto.createHash('sha256').update(JSON.stringify(auth)).digest('hex')
      : '';
    const key = JSON.stringify([proxy, authDigest]);
    await Promise.all(sessions.filter(Boolean).map(async currentSession => {
      if (expectedVersion !== version) throw new Error('代理设置已被更新');
      if (sessionProxyConfigs.get(currentSession) !== key) {
        await currentSession.setProxy(proxy);
        if (expectedVersion === version) await currentSession.clearAuthCache?.();
        if (expectedVersion === version) await currentSession.closeAllConnections?.();
      }
      if (expectedVersion !== version) {
        sessionProxyConfigs.delete(currentSession);
        await applyToSession(desired, [currentSession], version);
        throw new Error('代理设置已被更新');
      }
      sessionProxyConfigs.set(currentSession, key);
    }));
    if (expectedVersion === version) activeAuth = auth;
  }

  function parseSystemProxyRule(rule) {
    if (typeof rule !== 'string') return null;
    for (const part of rule.split(';')) {
      const trimmed = part.trim();
      const match = /^(PROXY|HTTPS)\s+([^\s;]+)$/i.exec(trimmed);
      if (match) {
        const scheme = match[1].toUpperCase() === 'HTTPS' ? 'https' : 'http';
        return `${scheme}://${match[2]}`;
      }
    }
    return null;
  }

  async function resolveSystemProxyFromSession(sessions) {
    const primary = sessions.find(item => item && typeof item.resolveProxy === 'function');
    if (!primary) return null;
    try {
      const rule = await primary.resolveProxy(config.testUrl);
      return parseSystemProxyRule(rule);
    } catch (_) {
      return null;
    }
  }

  async function apply(settings) {
    const resolved = config.resolve(settings);
    const currentVersion = ++version;
    desired = resolved;
    const sessions = getSessions();
    try { await applyToSession(resolved, sessions, currentVersion); }
    catch (error) {
      if (error?.message === '代理设置已被更新') throw error;
      throw new Error('设置网络代理失败，请重试。');
    }
    if (currentVersion !== version) throw new Error('代理设置已被更新');
    let effective = resolved;
    if (resolved.mode === 'system' && !resolved.url) {
      const systemUrl = await resolveSystemProxyFromSession(sessions);
      if (currentVersion !== version) throw new Error('代理设置已被更新');
      if (systemUrl) {
        effective = { mode: 'custom', url: systemUrl };
      }
    }
    config.applyToEnv(effective);
    log(`[Proxy] mode=${resolved.mode}${effective.url && resolved.mode === 'system' ? ` (system=${config.publicUrl(effective.url)})` : ''}`);
    return resolved;
  }

  function withTimeout(settings, timeoutMs) {
    let timer;
    return Promise.race([
      apply(settings),
      new Promise((_, reject) => { timer = schedule(() => reject(new Error('代理启动超时')), timeoutMs); }),
    ]).finally(() => cancel(timer));
  }

  async function startup(settings) {
    try {
      config.validateDraft(settings);
      await withTimeout(settings, 15000);
      return { fallback: false, reason: '', fallbackError: '' };
    } catch (error) {
      let fallbackError = '';
      try { await withTimeout({ ...settings, proxy_enabled: false, proxy_mode: 'direct' }, 5000); }
      catch (fallback) { fallbackError = fallback.message; }
      return { fallback: true, reason: error.message, fallbackError };
    }
  }

  return {
    sessionProxyConfigs,
    matches,
    applyToSession,
    apply,
    withTimeout,
    startup,
    get activeAuth() { return activeAuth; },
    get desired() { return desired; },
  };
}

module.exports = { createProxyManager };
