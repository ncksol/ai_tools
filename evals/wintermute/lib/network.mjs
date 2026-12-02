// eval-run's network rules (issue 163, "Network"): IPv4 and IPv6 allow DNS and outbound TCP 443 and drop the rest;
// instance metadata (169.254.169.254) is dropped; the platform address 168.63.129.16 is reachable for DNS only.
// DOCKER-USER covers containers but not the host job's own traffic, so the host gets its own chain from OUTPUT. Each
// chain is ours alone, rebuilt in place, and jumped to from the first rule of its parent chain. Checks from the host
// job and from a test container prove both before any trial.
export const CHAINS = Object.freeze({ host: 'WM-EGRESS-HOST', container: 'WM-EGRESS-CT' });
export const METADATA = '169.254.169.254';
export const PLATFORM = '168.63.129.16';
export const FAMILIES = Object.freeze({ ipv4: 'iptables', ipv6: 'ip6tables' });
const ALLOWED = [['udp', '53'], ['tcp', '53'], ['tcp', '443']];
const ICMP6_NAMES = { 'router-solicitation': '133', 'router-advertisement': '134', 'neighbour-solicitation': '135',
  'neighbor-solicitation': '135', 'neighbour-advertisement': '136', 'neighbor-advertisement': '136' };

// The rules of one chain, in order, each as iptables arguments after `-A <chain>`.
export function chainRules(family, scope) {
  if (!FAMILIES[family] || !CHAINS[scope]) throw new Error(`Unknown network rule set ${family}/${scope}`);
  const rules = [];
  if (scope === 'host') rules.push(['-o', 'lo', '-j', 'RETURN']);
  if (family === 'ipv4') {
    rules.push(['-d', `${METADATA}/32`, '-j', 'DROP']);
    for (const [proto, port] of ALLOWED.filter(([, p]) => p === '53')) rules.push(['-d', `${PLATFORM}/32`, '-p', proto, '--dport', port, '-j', 'RETURN']);
    rules.push(['-d', `${PLATFORM}/32`, '-j', 'DROP']);
  } else {
    // Neighbour discovery and router discovery keep the IPv6 link working.
    for (const type of ['133', '134', '135', '136']) rules.push(['-p', 'ipv6-icmp', '--icmpv6-type', type, '-j', 'RETURN']);
  }
  rules.push(['-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-j', 'RETURN']);
  for (const [proto, port] of ALLOWED) rules.push(['-p', proto, '--dport', port, '-j', 'RETURN']);
  rules.push(['-j', 'DROP']);
  return rules;
}

// One `-S` rule line in a canonical form, so that what iptables prints compares equal to what was added.
export function normalizeRule(line) {
  const t = line.trim().split(/\s+/), out = [];
  for (let i = 0; i < t.length; i++) {
    const [flag, value] = [t[i], t[i + 1]];
    if (flag === '-m' && ['tcp', 'udp', 'icmp6', 'icmpv6'].includes(value)) i++;
    else if (flag === '-d' || flag === '-s') { out.push(flag, value.replace(/\/(?:32|128)$/, '')); i++; }
    else if (flag === '-p') { out.push(flag, ['icmpv6', 'ipv6-icmp', '58'].includes(value) ? 'ipv6-icmp' : value); i++; }
    else if (flag === '--ctstate') { out.push(flag, value.split(',').sort().join(',')); i++; }
    else if (flag === '--icmpv6-type') { out.push(flag, ICMP6_NAMES[value] ?? value); i++; }
    else out.push(flag);
  }
  return out.join(' ');
}
const appended = (listing, chain) => listing.split('\n').map(l => l.trim()).filter(l => l.startsWith(`-A ${chain} `))
  .map(normalizeRule);

// True when `chainListing` (`-S <chain>`) holds exactly the expected rules and `parentListing` (`-S <parent>`) jumps
// to the chain in its first rule.
export function verifyChain({ family, scope, parent, chainListing, parentListing }) {
  const chain = CHAINS[scope];
  const want = chainRules(family, scope).map(rule => normalizeRule(['-A', chain, ...rule].join(' ')));
  const have = appended(chainListing, chain);
  const first = appended(parentListing, parent)[0];
  return have.length === want.length && have.every((rule, i) => rule === want[i]) && first === `-A ${parent} -j ${chain}`;
}

// Applies one family's two chains with `run(bin, args)` → { status, stdout, stderr }, and returns the parent chains.
// Idempotent: a chain is created only when missing, then flushed and refilled; every old jump is removed before the
// one at position 1 is inserted.
export function applyRules(family, run) {
  const bin = FAMILIES[family];
  const must = args => {
    const result = run(bin, args);
    if (result.status !== 0) throw new Error(`${bin} ${args.join(' ')} failed: ${String(result.stderr ?? '').trim().split('\n')[0]}`);
    return result;
  };
  const parents = { host: 'OUTPUT', container: run(bin, ['-S', 'DOCKER-USER']).status === 0 ? 'DOCKER-USER' : 'FORWARD' };
  for (const scope of ['host', 'container']) {
    const chain = CHAINS[scope], parent = parents[scope];
    if (run(bin, ['-S', chain]).status !== 0) must(['-N', chain]);
    must(['-F', chain]);
    for (const rule of chainRules(family, scope)) must(['-A', chain, ...rule]);
    for (let n = 0; run(bin, ['-C', parent, '-j', chain]).status === 0; n++) {
      if (n > 20) throw new Error(`${bin}: too many jumps to ${chain} in ${parent}`);
      must(['-D', parent, '-j', chain]);
    }
    must(['-I', parent, '1', '-j', chain]);
  }
  return parents;
}

// Probes, each a TCP connect that must end `open` or blocked. Blocked is a drop: a timeout, or the local refusal a
// DROP in OUTPUT gives (EPERM, EACCES) or an unreachable route. A refused connection reached a host, so it isn't blocked.
export const BLOCKED = Object.freeze(['timeout', 'EPERM', 'EACCES', 'EHOSTUNREACH', 'ENETUNREACH']);
export const IPV4_PROBES = Object.freeze([
  { name: 'github-443', host: 'github.com', port: 443, expect: 'open' },
  { name: 'github-80', host: 'github.com', port: 80, expect: 'blocked' },
  { name: 'github-22', host: 'github.com', port: 22, expect: 'blocked' },
  { name: 'metadata-80', host: METADATA, port: 80, expect: 'blocked' },
  { name: 'platform-80', host: PLATFORM, port: 80, expect: 'blocked' },
  { name: 'platform-32526', host: PLATFORM, port: 32526, expect: 'blocked' },
]);
export const IPV6_PROBES = Object.freeze([
  { name: 'ipv6-443', host: '2606:4700:4700::1111', port: 443, expect: 'open' },
  { name: 'ipv6-80', host: '2606:4700:4700::1111', port: 80, expect: 'blocked' },
]);

// A CommonJS script for `node -e`, on the host or in the eval image. It prints one JSON line:
// { dns: { system, platform }, tcp: { <name>: <result> } }; names resolve over IPv4 first.
export function probeScript(probes, timeoutMs = 4000) {
  return `'use strict';
const net = require('net'), dns = require('dns').promises;
const probes = ${JSON.stringify(probes)};
const T = ${Number(timeoutMs)};
const within = p => Promise.race([p, new Promise((_, no) => setTimeout(() => no(Object.assign(new Error('t'), { code: 'timeout' })), T).unref())]);
const connect = (host, port) => new Promise(done => {
  const s = net.connect({ host, port });
  const end = r => { s.destroy(); clearTimeout(timer); done(r); };
  const timer = setTimeout(() => end('timeout'), T);
  s.once('connect', () => end('open'));
  s.once('error', e => end(e.code || 'error'));
});
(async () => {
  const out = { dns: {}, tcp: {} };
  const names = {};
  try { names['github.com'] = (await within(dns.lookup('github.com', { family: 4 }))).address; out.dns.system = 'ok'; }
  catch (e) { out.dns.system = e.code || 'error'; }
  try {
    const r = new dns.Resolver(); r.setServers(['${PLATFORM}']);
    out.dns.platform = (await within(r.resolve4('github.com'))).length ? 'ok' : 'empty';
  } catch (e) { out.dns.platform = e.code || 'error'; }
  for (const p of probes) {
    const host = net.isIP(p.host) ? p.host : names[p.host];
    out.tcp[p.name] = host ? await connect(host, p.port) : 'dns_failed';
  }
  console.log(JSON.stringify(out));
})();
`;
}

// The probe script's output, or null when it isn't the one JSON line it prints.
export function parseProbeOutput(stdout) {
  const line = String(stdout ?? '').trim().split('\n').at(-1);
  try {
    const value = JSON.parse(line);
    return value && typeof value.dns === 'object' && typeof value.tcp === 'object' ? value : null;
  } catch { return null; }
}

// The names of the probes that didn't behave; DNS failures are `dns-system` and `dns-platform`.
export function probeFailures(output, probes, { dns = true } = {}) {
  if (!output) return ['probe_output'];
  const failed = [];
  if (dns && output.dns?.system !== 'ok') failed.push('dns-system');
  if (dns && output.dns?.platform !== 'ok') failed.push('dns-platform');
  for (const p of probes) {
    const result = output.tcp?.[p.name];
    if (p.expect === 'open' ? result !== 'open' : !BLOCKED.includes(result)) failed.push(p.name);
  }
  return failed;
}
