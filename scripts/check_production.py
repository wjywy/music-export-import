#!/usr/bin/env python3
"""One read-only snapshot of Dukou. Emit counters, never raw logs or Docker environment."""
import argparse
from collections import Counter
import http.client
import json
import re
import shutil
import subprocess
import time

SERVICES = {'web': 'dukou-web-1', 'api': 'dukou-api-1', 'mysql': 'dukou-mysql-1',
            'tuneweave': 'dukou-tuneweave'}
LIMIT = 100000
HTTP = re.compile(r'"(?:GET|POST|HEAD|PUT|PATCH|DELETE|OPTIONS) ([^ ?]+)[^ ]* HTTP/[\d.]+" (\d{3}) ')
PLATFORM = r'(qq|netease|apple|kuwo|qishui|kugou|unknown)'
PUSH = re.compile(r'push_issue platform=' + PLATFORM +
                  r' stage=(preparing|matching|resolving|creating|writing|verifying|done)'
                  r' outcome=(error|unverified|incomplete) status=(\d{3})\b')
MATCH = re.compile(r'match_failure platform=' + PLATFORM +
                   r' code=(UNAVAILABLE|AUTH_REQUIRED|RATE_LIMITED|UNEXPECTED) upstream=(\d{1,3})\b')
SEARCH = re.compile(r'qq_search action=(pause|fallback) code=(UNAVAILABLE|RATE_LIMITED) upstream=(\d{1,3})\b')
CHECK = re.compile(r'write_check platform=(kuwo|qishui) outcome=(confirmed|unverified)\b')
RESULT = re.compile(r'push_result platform=' + PLATFORM + r' outcome=(written|empty|authorization)\b')
ANSI = re.compile(r'\x1b\[[\d;]*m')


def route(path):
    if path in ('/site.webmanifest', '/og-image.png'):
        return path[1:]
    if not path.startswith('/api/'):
        return 'static'
    if path.endswith('/push') or path.endswith('/match'):
        return path.split('/')[-1]
    name = path.split('/')[2]
    return name if name in ('imports', 'platforms', 'playlists', 'accounts', 'auth', 'health') else 'other'


def classify(service, raw):
    """Return (severity, fixed label). Log data cannot select commands, paths or output text."""
    line = ANSI.sub('', raw)
    if service == 'web':
        match = HTTP.search(line)
        if match:
            path, status = match.groups()
            endpoint = route(path)
            if status.startswith('5') or (status.startswith('4') and endpoint in ('site.webmanifest', 'og-image.png')):
                return 'review', 'web.{}.{}'.format(endpoint, status)
            if status.startswith('4'):
                return 'info', 'web.{}.{}'.format(endpoint, status)
        elif re.search(r'\[(?:emerg|alert|crit|error)\]', line):
            return 'review', 'web.nginx_error'
    elif service == 'api':
        result = RESULT.search(line)
        if result:
            return 'info', 'push.{}.{}'.format(*result.groups())
        check = CHECK.search(line)
        if check:
            label = 'write_check.{}.{}'.format(*check.groups())
            if check[1] == 'kuwo' and re.search(r'\bvia=public\b', line):
                label += '.public'
            return ('info' if check[2] == 'confirmed' else 'review'), label
        for pattern, prefix in ((PUSH, 'push'), (MATCH, 'match'), (SEARCH, 'qq_search')):
            found = pattern.search(line)
            if found:
                groups = found.groups()
                level = 'info' if groups[0] == 'fallback' else 'review'
                return level, prefix + '.' + '.'.join(groups)
        if 'kuwo_search action=retry code=upstream_timeout' in line:
            return 'info', 'kuwo_search.retry'
        if re.search(r'\b(?:ERROR|FATAL|UnhandledPromiseRejection|UncaughtException|QueryFailedError|ENOSPC|ECONNREFUSED)\b', line):
            return 'review', 'api.error'
        if re.search(r'\bWARN\b|recommend\.request-failed', line):
            return 'info', 'api.warning'
    elif service == 'mysql':
        if re.search(r'\[(?:ERROR|Fatal)\]|crash recovery|No space left', line, re.I):
            return 'review', 'mysql.error'
        if '[Warning]' in line:
            return 'info', 'mysql.warning'
    elif service == 'tuneweave':
        # One HTTP summary per request. Do not count the provider's stack lines as more failed requests.
        if 'HTTP request' in line:
            status = re.search(r'\bstatus=(429|5\d\d)\b', line)
            if status:
                provider = re.search(r'\b(soda|kuwo)\b', line)
                method = re.search(r'\bmethod=(GET|PUT|POST)\b', line)
                endpoint = re.search(r'/v1/(search|auth|playlists)\b', line)
                route_name = endpoint[1] if endpoint else 'other'
                if route_name == 'playlists' and '/tracks' in line:
                    route_name = 'order' if '/tracks/order' in line else 'tracks'
                return 'review', 'tuneweave.{}.{}.{}.{}'.format(
                    provider[1] if provider else 'unknown', route_name, method[1] if method else 'other', status[1])
        elif re.search(r'(?i)\b(?:panic|fatal|out of memory|segmentation fault)\b', line):
            return 'review', 'tuneweave.fatal'
        elif re.search(r'\bERROR\b', line):
            return 'info', 'tuneweave.error_line'
    elif service == 'kernel':
        if re.search(r'oom-kill|out of memory:|killed process \d+|I/O error|no space left', line, re.I):
            return 'review', 'host.memory_or_io'
    return None


def scan(source, cmd, report):
    count = 0
    try:
        with subprocess.Popen(['timeout', '45s', 'sudo', '-n'] + cmd, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT) as proc:
            for raw in proc.stdout:
                count += 1
                finding = classify(source, raw.decode('utf-8', 'replace'))
                if finding:
                    report[finding[0]][finding[1]] += 1
            if proc.wait() != 0:
                report['incomplete'].append(source + '.logs_unavailable')
    except OSError:
        report['incomplete'].append(source + '.logs_unavailable')
    report['lines'][source] = count
    if count >= LIMIT:
        report['incomplete'].append(source + '.tail_limit')


def inspect(service, name, start, report):
    fmt = ('{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} '
           '{{.State.OOMKilled}} {{.RestartCount}} {{.Created}}')
    try:
        data = subprocess.check_output(['sudo', '-n', 'docker', 'inspect', '-f', fmt, name],
                                       timeout=12, stderr=subprocess.DEVNULL).decode('ascii')
        state, health, oom, restarts, created = data.split()
        if state != 'running' or health not in (('healthy', 'none') if service == 'web' else ('healthy',)):
            report['review'][service + '.unhealthy'] += 1
        if oom == 'true':
            report['review'][service + '.oom'] += 1
        if created[:19] > time.strftime('%Y-%m-%dT%H:%M:%S', time.gmtime(start)):
            report['incomplete'].append(service + '.container_newer_than_window')
        report['containers'][service] = {'running': state == 'running', 'healthy': health == 'healthy'
                                         if health != 'none' else None, 'lifetime_restarts': int(restarts)}
    except (OSError, ValueError, subprocess.SubprocessError):
        report['incomplete'].append(service + '.inspect_failed')


def probe(port, path):
    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=6)
    try:
        conn.request('GET', path)
        response = conn.getresponse()
        if response.status != 200:
            return False
        body = response.read(8192)
        if path == '/api/health':
            data = json.loads(body)
            return isinstance(data, dict) and data.get('ok') is True and data.get('driver') == 'mysql'
        if path == '/site.webmanifest':
            return isinstance(json.loads(body), dict)
        return body.startswith(b'\x89PNG\r\n\x1a\n')
    except (OSError, ValueError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8090)
    parser.add_argument('--since', type=int, help='Unix timestamp, defaults to the last 24 hours')
    args = parser.parse_args()
    end = int(time.time())
    start = args.since if args.since is not None else end - 86400
    if not 0 < end - start <= 7 * 86400 or not 1 <= args.port <= 65535:
        parser.error('require a past timestamp within 7 days and a valid port')
    report = {'since': start, 'until': end, 'containers': {}, 'lines': {}, 'review': Counter(),
              'info': Counter(), 'incomplete': []}
    for service, name in SERVICES.items():
        inspect(service, name, start, report)
        scan(service, ['docker', 'logs', '--since', str(start), '--until', str(end),
                       '--tail', str(LIMIT), name], report)
    scan('kernel', ['journalctl', '-k', '--since', '@' + str(start), '--until', '@' + str(end),
                    '--no-pager', '-n', str(LIMIT)], report)
    report['disk_free_mib'] = shutil.disk_usage('/').free // (1024 * 1024)
    if report['disk_free_mib'] < 1536:
        report['review']['host.low_disk'] += 1
    with open('/proc/meminfo') as mem:
        for line in mem:
            if line.startswith('MemAvailable:'):
                report['available_mib'] = int(line.split()[1]) // 1024
                if report['available_mib'] < 128:
                    report['review']['host.low_memory'] += 1
    for path in ('/api/health', '/site.webmanifest', '/og-image.png'):
        if not probe(args.port, path):
            report['review']['probe.' + route(path)] += 1
    print(json.dumps(report, indent=2, sort_keys=True))
    return 2 if report['incomplete'] else int(bool(report['review']))


if __name__ == '__main__':
    raise SystemExit(main())
