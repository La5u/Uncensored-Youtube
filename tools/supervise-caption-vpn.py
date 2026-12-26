#!/usr/bin/env python3
"""Linux caption-worker supervisor. Never activates host VPN connections.

Usage: python tools/supervise-caption-vpn.py CONFIG.json
Config: {namespaces: ["uncensored-vpn-..."], lanes: [{args: ["node",
"tools/download-paired-captions.js", ...], log: "logs/lane.log"}]}.
Optional manageNamespaces:true uses the local whitelisted setup helper on demand,
with a two-tunnel cap; only idle namespaces may be removed.
Stopping this supervisor leaves download workers running. One supervisor per project.
"""
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent.parent
# The downloader emits this once per exhausted request, including DNS failures.
FAILURE = re.compile(r"^\[yt-dlp\] rate limited; pausing new requests")
BLOCKED = re.compile(r"HTTP(?: Error)?[ :]+429\b|Too Many Requests|Sign in to confirm|confirm you[.’']?re not a bot", re.I)
LIST_SUCCESS = re.compile(r"\] list .+: \d+ listed, \d+ new$")
SUCCESS = re.compile(r"\] \[\d+\] (?:paired-saved|no-censored-slots|no-allowed-words|no-manual|no-automatic)\b")
COOLDOWN = 1800
INFRA_COOLDOWN = 60
RETRY = 30
POLL = 10  # notice a failed worker quickly; each idle second is lost route time


def route_delay(result):
    return COOLDOWN if result == 'blocked' else INFRA_COOLDOWN


setup_failures = {}  # namespace -> (consecutive setup failures, monotonic retry time)


def log(message):
    print(time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), message, flush=True)


def option(args, name):
    return args[args.index(name) + 1]


def validate(config):
    assert config['namespaces'] and len(set(config['namespaces'])) == len(config['namespaces'])
    assert all(re.fullmatch(r'uncensored-vpn-[a-z0-9-]+', n) for n in config['namespaces'])
    state_paths = set()
    for lane in config['lanes']:
        args = lane['args']
        assert args[:2] == ['node', 'tools/download-paired-captions.js']
        modes = ['--manual-auto-only', '--synthetic-auto-only', '--auto-auto-only']
        assert sum(m in args and option(args, m) == 'true' for m in modes) == 1
        assert option(args, '--jobs') == '1' and option(args, '--audio-target') == '0'
        report, ledger = option(args, '--report'), option(args, '--checked-ledger')
        report_path = (ROOT / report).resolve()
        ledger_path = (ROOT / ledger).resolve()
        assert report_path != ledger_path
        assert report_path not in state_paths and ledger_path not in state_paths
        state_paths.update((report_path, ledger_path))
        assert lane['log']
    assert state_paths
    assert type(config.get('maxWorkers', len(config['lanes']))) is int
    assert config.get('maxWorkers', len(config['lanes'])) > 0


def processes():
    result = {}
    for p in Path('/proc').iterdir():
        if not p.name.isdigit():
            continue
        try:
            stat = (p / 'stat').read_text().split(') ')[1].split()
            if stat[0] != 'Z':
                result[int(p.name)] = (int(stat[1]), stat[19],
                    (p / 'cmdline').read_bytes().decode().strip('\0').split('\0'))
        except (OSError, UnicodeError, IndexError):
            pass
    return result


def workers(lane, procs):
    report = str((ROOT / option(lane['args'], '--report')).resolve())
    found = []
    for pid, (_, _, args) in procs.items():
        if len(args) < 2 or Path(args[0]).name != 'node' or '--report' not in args:
            continue
        try:
            cwd = Path(f'/proc/{pid}/cwd').resolve()
            if cwd != ROOT or Path(args[1]).name != 'download-paired-captions.js':
                continue
            if str((cwd / option(args, '--report')).resolve()) == report:
                if args != lane['args']:
                    raise RuntimeError(f'PID {pid}: queue arguments changed; refusing takeover')
                found.append(pid)
        except FileNotFoundError:
            continue
    if len(found) > 1:
        raise RuntimeError('Multiple writers: refusing rotation')
    return found


def namespace(pid, allowed):
    inode = os.stat(f'/proc/{pid}/ns/net').st_ino
    return next((n for n in allowed if Path('/run/netns', n).exists()
                 and os.stat(Path('/run/netns', n)).st_ino == inode), None)


def stop_tree(pid):
    # Snapshot identities: never signal a recycled PID or unrelated worker.
    procs = processes()
    tree = {pid}
    while True:
        more = {p for p, (parent, _, _) in procs.items() if parent in tree}
        if more <= tree:
            break
        tree |= more
    identities = {p: procs[p][1] for p in tree if p in procs}
    for sig in [signal.SIGTERM, signal.SIGKILL]:
        for p, identity in identities.items():
            current = processes().get(p)
            if current and current[1] == identity:
                try:
                    os.kill(p, sig)
                except ProcessLookupError:
                    pass  # Exited after the identity check. Continue with the rest of the tree.
        deadline = time.monotonic() + (30 if sig == signal.SIGTERM else 5)
        while time.monotonic() < deadline:
            current = processes()
            if not any(p in current and current[p][1] == identity for p, identity in identities.items()):
                return
            time.sleep(1)
    raise RuntimeError('Old worker descendants still active; refusing restart')


def health(lane):
    path = ROOT / lane['log']
    try:
        with path.open('rb') as stream:
            stat = os.fstat(stream.fileno())
            if stat.st_size < lane['offset']:
                lane['offset'] = 0
                lane['pending'] = ''
            stream.seek(lane['offset'])
            chunk = stream.read()
            lane['offset'] = stream.tell()
    except FileNotFoundError:
        lane['offset'], lane['pending'] = 0, ''
        return False
    lane['pending'] += chunk.decode(errors='replace')
    lines = lane['pending'].split('\n')
    lane['pending'] = lines.pop()
    for line in lines:
        if FAILURE.search(line):
            lane['failures'] += 1
            lane['blocked'] = lane.get('blocked') or bool(BLOCKED.search(line))
        elif SUCCESS.search(line) or LIST_SUCCESS.search(line):
            lane['failures'] = 0
            lane['blocked'] = False
    # The downloader has already exhausted its own retries before FAILURE is logged.
    # Probe/rotate now instead of waiting through repeated four-minute backoffs.
    return lane['failures'] >= 1 or time.time() - stat.st_mtime > 1200


def prepare_namespace(ns, allowed):
    if ns not in allowed:
        raise ValueError('Namespace is not allowed')
    if Path('/run/netns', ns).exists():
        return True
    failures, retry_at = setup_failures.get(ns, (0, 0))
    if time.monotonic() < retry_at:
        return False
    helper = ROOT / 'tmp/isolated-vpn-netns.sh'
    # Reclaim only idle, explicitly allowed tunnels. Never remove a worker's route.
    for other in allowed:
        if not Path('/run/netns', other).exists():
            continue
        pids = subprocess.run(['sudo', '-n', 'ip', 'netns', 'pids', other],
                              capture_output=True, text=True)
        if pids.returncode == 0 and not pids.stdout.strip():
            subprocess.run([str(helper), 'cleanup-one', other.removeprefix('uncensored-vpn-').upper()],
                           check=True)
    if len(list(Path('/run/netns').glob('uncensored-vpn-*'))) >= 2:
        log('Two tunnels already active; not disturbing busy namespaces')
        return False
    if subprocess.run([str(helper), 'setup-one', ns.removeprefix('uncensored-vpn-').upper()]).returncode == 0:
        setup_failures.pop(ns, None)
        return True
    # Dead routes cost a slow setup check each time; back off instead of retrying every rotation.
    delay = min(COOLDOWN, INFRA_COOLDOWN * 2 ** (failures + 1))
    setup_failures[ns] = (failures + 1, time.monotonic() + delay)
    log(f'{ns}: setup failed {failures + 1}x; skipping it for {delay // 60} minutes')
    return False


def probe_result(ns):
    if not Path('/run/netns', ns).exists():
        return 'unavailable'
    # A tiny YouTube endpoint checks reachability without spending the route's caption budget;
    # the worker's first request shows whether captions are rate limited.
    cmd = ['sudo', '-n', 'ip', 'netns', 'exec', ns, 'runuser', '-u', 'lasu', '--',
           'curl', '-sS', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '15',
           'https://www.youtube.com/generate_204']
    status = subprocess.run(cmd, capture_output=True, text=True).stdout.strip()
    return {'204': 'ok', '429': 'blocked'}.get(status, 'infrastructure')


def probe(ns):
    return probe_result(ns) == 'ok'


def start(lane, ns):
    if workers(lane, processes()):
        raise RuntimeError('Writer appeared during probe; refusing duplicate')
    # Reject damaged saved state rather than resetting progress.
    for flag in ['--config', '--report', '--checked-ledger']:
        json.loads((ROOT / option(lane['args'], flag)).read_text())
    cmd = ['sudo', '-n', 'ip', 'netns', 'exec', ns, 'runuser', '-u', 'lasu', '--'] + lane['args']
    with (ROOT / lane['log']).open('ab', buffering=0) as stream:
        stream.write(f'\n=== Automatic VPN resume via {ns}; saved report/ledger retained ===\n'.encode())
        child = subprocess.Popen(cmd, cwd=ROOT, stdin=subprocess.DEVNULL,
                                 stdout=stream, stderr=stream, start_new_session=True)
    Path(ROOT / lane['log']).with_suffix('.pid').write_text(str(child.pid) + '\n')
    lane['offset'] = (ROOT / lane['log']).stat().st_size
    lane['failures'], lane['pending'] = 0, ''
    lane['next'] = time.monotonic() + RETRY
    lane['turn'] = time.monotonic()
    lane['launchUntil'] = time.monotonic() + 30
    log(f"Resumed {option(lane['args'], '--report')} via {ns}; launcher {child.pid}")
    return child


def main(config):
    os.chdir(ROOT)
    validate(config)
    with open(ROOT / 'logs/caption-vpn-supervisor.lock', 'a+') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock.seek(0)
        lock.truncate()
        lock.write(str(os.getpid()))
        lock.flush()
        monitor(config)


def monitor(config):
    cooldown, children = {}, []
    for lane in config['lanes']:
        try:
            size = (ROOT / lane['log']).stat().st_size
        except FileNotFoundError:
            size = 0
        offset = max(0, size - 8192) if config.get('inspectRecentLogOnStart') is True else size
        lane.update(offset=offset, failures=0, pending='', next=0,
                    turn=time.monotonic() if workers(lane, processes()) else 0)
    log('Monitoring existing workers; no startup interruption. Worker-only namespaces; '
        f'on-demand setup={config.get("manageNamespaces") is True}.')
    while True:
        children[:] = [c for c in children if c.poll() is None]
        for lane in sorted(config['lanes'], key=lambda lane: lane['turn']):
            try:
                unhealthy = health(lane)
                procs = processes()
                pids = workers(lane, procs)
                if (pids and not unhealthy) or time.monotonic() < lane['next']:
                    continue
                report = json.loads((ROOT / option(lane['args'], '--report')).read_text())
                if report.get('queueComplete') is True:
                    # A worker can finish its queue before the launch guard expires.
                    # Do not let that stale reservation hold the global cap hostage.
                    if not pids:
                        lane['launchUntil'] = 0
                    continue
                if not pids:
                    running = sum(bool(workers(other, procs)) or
                                  time.monotonic() < other.get('launchUntil', 0)
                                  for other in config['lanes'])
                    if running >= config.get('maxWorkers', len(config['lanes'])):
                        continue
                current = namespace(pids[0], config['namespaces']) if pids else None
                if pids and not current:
                    raise RuntimeError('Worker outside allowed namespaces; refusing takeover')
                lane['next'] = time.monotonic() + RETRY
                if lane.pop('blocked', False) and current:
                    # The worker saw YouTube 429s; a one-off probe passing does not clear the route.
                    cooldown[current] = time.monotonic() + COOLDOWN
                    log(f'{current}: worker hit HTTP 429; cooling it for {COOLDOWN // 60} minutes')
                current_ready = cooldown.get(current, 0) <= time.monotonic()
                if current and current_ready:
                    # Generic worker logs do not establish a YouTube block.
                    cooldown[current] = time.monotonic() + INFRA_COOLDOWN
                # Another lane's route is not a fresh IP: sharing it doubles that route's load.
                busy = {namespace(pid, config['namespaces']) for other in config['lanes'] if other is not lane
                        for pid in workers(other, procs)}
                target, unavailable = None, set()
                for ns in config['namespaces']:
                    if ns == current or ns in busy or cooldown.get(ns, 0) > time.monotonic():
                        continue
                    if config.get('manageNamespaces') is True and not prepare_namespace(ns, config['namespaces']):
                        unavailable.add(ns)
                        log(f'{ns}: namespace unavailable; deferring (not a YouTube rate-limit result)')
                        continue
                    log(f'Testing captions through {ns}')
                    result = probe_result(ns)
                    if result == 'ok':
                        target = ns
                        break
                    if result != 'unavailable':
                        cooldown[ns] = time.monotonic() + route_delay(result)
                    log(f'{ns}: caption probe {result}; deferring')
                # One probe passing does not prove the route survives sustained use: if the worker
                # failed again after an in-place restart here, rotate instead of retrying in place.
                if (not target and current and lane.get('inPlace') != current
                        and current_ready):
                    # At the two-tunnel account cap, break-before-make cannot safely
                    # probe a cold alternate. A healthy current route can still
                    # recover a downloader stuck in its own rate-limit/backoff state.
                    log(f'Testing current route {current} for in-place recovery')
                    result = probe_result(current)
                    if result == 'ok':
                        target = current
                        log(f'{current}: route healthy; restarting only the unhealthy worker')
                    elif result != 'unavailable':
                        cooldown[current] = time.monotonic() + route_delay(result)
                if not target and current and pids and config.get('manageNamespaces') is True:
                    # The current route failed and the cap blocks a cold alternate: release the
                    # unhealthy (resumable) worker and its tunnel, then break before make.
                    log(f'{current}: route failed; releasing it to rotate at the tunnel cap')
                    if not health(lane):
                        log('Worker recovered during probe; leaving it running')
                        continue
                    if workers(lane, processes()) != pids:
                        raise RuntimeError('Writer changed during probe; deferring')
                    stop_tree(pids[0])
                    pids = []
                    occupants = subprocess.run(['sudo', '-n', 'ip', 'netns', 'pids', current],
                                               capture_output=True, text=True)
                    if occupants.returncode != 0 or occupants.stdout.strip():
                        log(f'{current}: namespace still busy; refusing cleanup')
                        continue
                    helper = ROOT / 'tmp/isolated-vpn-netns.sh'
                    subprocess.run([str(helper), 'cleanup-one', current.removeprefix('uncensored-vpn-').upper()],
                                   check=True)
                    for ns in config['namespaces']:
                        # Routes that only failed setup at the cap are untested, not rate limited.
                        if ns == current or ns in busy or (cooldown.get(ns, 0) > time.monotonic() and ns not in unavailable):
                            continue
                        if not prepare_namespace(ns, config['namespaces']):
                            continue
                        result = probe_result(ns)
                        if result == 'ok':
                            target = ns
                            break
                        if result != 'unavailable':
                            cooldown[ns] = time.monotonic() + route_delay(result)
                        log(f'{ns}: caption probe {result}; deferring')
                if not target:
                    log('No verified route; retrying eligible routes in 30 seconds')
                    continue
                # Recheck after slow probes: do not stop a worker that recovered.
                if pids and not health(lane):
                    log('Worker recovered during probe; leaving it running')
                    continue
                if workers(lane, processes()) != pids:
                    raise RuntimeError('Writer changed during probe; deferring')
                if pids:
                    stop_tree(pids[0])
                lane['inPlace'] = target if target == current else None
                children.append(start(lane, target))
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
                log(f'Safe deferral: {error}')
                lane['next'] = time.monotonic() + RETRY
        time.sleep(POLL)


if __name__ == '__main__':
    main(json.loads(Path(sys.argv[1]).read_text()))
