import unittest
from collections import Counter
from unittest.mock import patch
from check_production import classify, inspect, scan


class ProductionChecks(unittest.TestCase):
    def test_web_classifies_old_and_sanitized_logs_without_returning_identifiers(self):
        for path in ['/api/playlists/private-id/match', '/api/playlists/:id/match']:
            line = '10.0.0.1 "POST {}?token=secret HTTP/1.1" 502 89 "private-url"'.format(path)
            self.assertEqual(classify('web', line), ('review', 'web.match.502'))
        self.assertEqual(classify('web', '"GET /api/accounts/qq/qr/private HTTP/1.1" 429 40'),
                         ('info', 'web.accounts.429'))
        self.assertEqual(classify('web', '"GET /site.webmanifest HTTP/1.1" 403 153'),
                         ('review', 'web.site.webmanifest.403'))
        self.assertIsNone(classify('web', '"POST /api/playlists/:id/push HTTP/1.1" 200 303'))

    def test_stream_errors_and_match_failures_are_actionable(self):
        self.assertEqual(classify('api', 'push_result platform=qq outcome=written added=12'),
                         ('info', 'push.qq.written'))
        self.assertEqual(classify('api', 'WARN push_issue platform=qq stage=matching outcome=error status=502'),
                         ('review', 'push.qq.matching.error.502'))
        self.assertEqual(classify('api', 'match_failure platform=qq code=UNAVAILABLE upstream=500 failed=120 total=120'),
                         ('review', 'match.qq.UNAVAILABLE.500'))
        self.assertEqual(classify('api', 'qq_search action=fallback code=UNAVAILABLE upstream=500'),
                         ('info', 'qq_search.fallback.UNAVAILABLE.500'))
        self.assertEqual(classify('api', '\033[31mERROR\033[0m SQL text password=secret'),
                         ('review', 'api.error'))
        self.assertIsNone(classify('api', 'push_issue platform=unknown-user stage=matching outcome=error status=500'))

    def test_provider_database_and_kernel_events(self):
        self.assertEqual(classify('tuneweave', 'ERROR HTTP request method=GET /v1/search?q=secret status=504 provider="kuwo"'),
                         ('review', 'tuneweave.kuwo.search.GET.504'))
        self.assertEqual(classify('tuneweave', 'ERROR HTTP request method=POST route=/v1/playlists/:id/tracks status=502 platform=kuwo'),
                         ('review', 'tuneweave.kuwo.tracks.POST.502'))
        self.assertEqual(classify('api', 'write_check platform=kuwo outcome=confirmed confirmed=100 total=100'),
                         ('info', 'write_check.kuwo.confirmed'))
        self.assertEqual(classify('api', 'write_check platform=kuwo outcome=unverified confirmed=0 total=1'),
                         ('review', 'write_check.kuwo.unverified'))
        self.assertEqual(classify('api', 'write_check platform=kuwo outcome=confirmed confirmed=100 total=100 via=public'),
                         ('info', 'write_check.kuwo.confirmed.public'))
        self.assertEqual(classify('api', 'write_check platform=kuwo outcome=unverified confirmed=10 total=100 via=public'),
                         ('review', 'write_check.kuwo.unverified.public'))
        self.assertEqual(classify('mysql', '[ERROR] no space left on device'),
                         ('review', 'mysql.error'))
        self.assertEqual(classify('kernel', 'Out of memory: Killed process 1 (mysqld)'),
                         ('review', 'host.memory_or_io'))

    def test_missing_permissions_and_missing_log_history_are_not_success(self):
        report = dict(lines={}, review=Counter(), info=Counter(), incomplete=[], containers={})
        with patch('check_production.subprocess.Popen', side_effect=OSError('secret')):
            scan('api', ['docker', 'logs'], report)
        with patch('check_production.subprocess.check_output',
                   return_value=b'running healthy false 5 2026-12-12T00:00:00Z'):
            inspect('mysql', 'db', 1, report)
        self.assertEqual(report['incomplete'], ['api.logs_unavailable', 'mysql.container_newer_than_window'])
        self.assertEqual(report['review'], {})
        self.assertNotIn('secret', str(report))


if __name__ == '__main__':
    unittest.main()
