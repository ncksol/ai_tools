import { spawnSync } from 'node:child_process';
import { ROOT } from '../lib/tasks.mjs';
import { readImagePin } from '../lib/image.mjs';
import { parseFlags, writeFact } from '../lib/run-facts.mjs';
import { FAMILIES, CHAINS, IPV4_PROBES, IPV6_PROBES, applyRules, verifyChain, probeScript, parseProbeOutput, probeFailures }
  from '../lib/network.mjs';

// eval-run: apply the network rules (lib/network.mjs), verify them in place, and probe from the host job and from a
// container of the pinned image. Writes the `network` fact; exits 1 when any part fails, so no trial starts.
const [command, ...rest] = process.argv.slice(2);
if (command !== 'apply-and-check') throw new Error('Usage: network.mjs apply-and-check --facts <dir>');
const { facts } = parseFlags(rest, ['facts']);
const run = (bin, args) => spawnSync('sudo', ['-n', bin, '-w', ...args], { encoding: 'utf8', timeout: 60000 });
const failures = { host: [], container: [], ipv6: [] };
const rulesOk = { ipv4: { host: false, container: false }, ipv6: { host: false, container: false } };

for (const family of Object.keys(FAMILIES)) {
  const bucket = scope => family === 'ipv6' ? failures.ipv6 : failures[scope];
  let parents;
  try { parents = applyRules(family, run); }
  catch (error) {
    console.error(`Applying the ${family} rules failed: ${error.message}`);
    for (const scope of Object.keys(CHAINS)) bucket(scope).push(`${family}-apply`);
    continue;
  }
  for (const scope of Object.keys(CHAINS)) {
    const listing = chain => run(FAMILIES[family], ['-S', chain]).stdout ?? '';
    rulesOk[family][scope] = verifyChain({ family, scope, parent: parents[scope],
      chainListing: listing(CHAINS[scope]), parentListing: listing(parents[scope]) });
    if (!rulesOk[family][scope]) bucket(scope).push(`${family}-${scope}-rules`);
    console.log(`${family} ${scope} rules in ${CHAINS[scope]} from ${parents[scope]}: ${rulesOk[family][scope] ? 'verified' : 'NOT as expected'}`);
    if (!rulesOk[family][scope]) console.log(listing(CHAINS[scope]) + listing(parents[scope]));
  }
}

const ipv6Route = (spawnSync('ip', ['-6', 'route', 'show', 'default'], { encoding: 'utf8', timeout: 10000 }).stdout ?? '').trim() !== '';
const hostProbes = ipv6Route ? [...IPV4_PROBES, ...IPV6_PROBES] : IPV4_PROBES;
const host = spawnSync(process.execPath, ['-e', probeScript(hostProbes)], { encoding: 'utf8', timeout: 120000 });
const hostOutput = parseProbeOutput(host.stdout);
const hostFailed = probeFailures(hostOutput, hostProbes);
failures.host.push(...hostFailed.filter(n => !n.startsWith('ipv6-')));
failures.ipv6.push(...hostFailed.filter(n => n.startsWith('ipv6-')));
console.log(`Host probes: ${JSON.stringify(hostOutput)}`);

// The test container runs like a trial's: the default bridge network, the pinned image, no credentials.
const pin = readImagePin(ROOT);
const container = spawnSync('docker', ['run', '--rm', '--pull', 'never', '--label', 'wintermute-eval=1', pin.tag,
  'node', '-e', probeScript(IPV4_PROBES)], { encoding: 'utf8', timeout: 180000 });
const containerOutput = parseProbeOutput(container.stdout);
failures.container.push(...probeFailures(containerOutput, IPV4_PROBES));
console.log(`Container probes: ${JSON.stringify(containerOutput)}${containerOutput ? '' : ` (${String(container.stderr ?? container.error ?? '').trim().split('\n')[0]})`}`);
console.log(`IPv6 default route: ${ipv6Route ? 'yes, probed from the host' : 'none; the IPv6 rules are verified in place'}`);

const verdict = list => list.length ? 'fail' : 'pass';
const fact = { host: verdict(failures.host), container: verdict(failures.container), ipv6: verdict(failures.ipv6),
  ipv6Route, failures: [...failures.host, ...failures.container, ...failures.ipv6] };
writeFact(facts, 'network', fact);
console.log(`Network check: host ${fact.host}, container ${fact.container}, IPv6 ${fact.ipv6}${fact.failures.length ? ` (${fact.failures.join(', ')})` : ''}`);
if (fact.failures.length) process.exitCode = 1;
