import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import notify

THREAD = '11111111-1111-4111-8111-111111111111'
PAYLOAD = {'session_id': THREAD, 'cwd': '/test/work', 'hook_event_name': 'Stop'}


class RoutingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.home_patch = patch.object(notify, 'HOME', self.root / '.codex')
        self.home_patch.start()
        self.addCleanup(self.home_patch.stop)
        self.addCleanup(self.tmp.cleanup)

    def test_desktop_runtime_overrides_vscode_creation_origin(self):
        target = notify.destination(PAYLOAD, {'originator': 'codex_vscode'},
                                    {'CODEX_INTERNAL_ORIGINATOR_OVERRIDE': 'codex_work_desktop'})
        self.assertEqual(target['app'], 'work')

    def test_local_desktop_environment_alias(self):
        self.assertEqual(notify.destination(PAYLOAD, {}, {'CODEX_INTERNAL_ORIGINATOR_OVERRIDE': 'Codex Desktop'})['app'], 'work')

    def test_saved_work_origin_survives_shared_ide_server_environment(self):
        self.assertEqual(notify.destination(PAYLOAD, {'originator': 'codex_work_desktop'},
                                           {'CODEX_INTERNAL_ORIGINATOR_OVERRIDE': 'codex_vscode'})['app'], 'work')

    def test_vscode_session(self):
        self.assertEqual(notify.destination(PAYLOAD, {'originator': 'codex_vscode'}, {})['app'], 'vscode')

    def test_no_guess_when_origin_is_unknown(self):
        with self.assertRaises(ValueError):
            notify.destination(PAYLOAD, {}, {})

    def test_per_thread_override_for_chat_moved_between_clients(self):
        p = notify.HOME / 'hooks/notification-routing.json'
        p.parent.mkdir(parents=True)
        p.write_text(json.dumps({'threads': {THREAD: {'app': 'work', 'host_id': 'remote-control:env_test'}}}))
        target = notify.destination(PAYLOAD, {'originator': 'codex_vscode'}, {})
        self.assertEqual(target, {'app': 'work', 'thread_id': THREAD, 'host_id': 'remote-control:env_test'})

    def test_native_work_uses_bundled_binary_and_specific_chat_not_activate(self):
        with patch.object(notify, 'bundled_notifier', return_value='/extension/bundled/terminal-notifier'):
            argv = notify.native_work_notification({'app': 'work', 'thread_id': THREAD}, 'Codex: Finished', 'work')
        self.assertEqual(argv[0], '/extension/bundled/terminal-notifier')
        self.assertEqual(argv[argv.index('-json') + 1], 'true')
        self.assertEqual(argv[argv.index('-timeout') + 1], '0')
        self.assertNotIn('-open', argv)  # The worker handles both body and Show.
        self.assertNotIn('-activate', argv)
        self.assertNotIn('-sender', argv)
        self.assertFalse(any('homebrew' in s for s in argv))

    def test_body_and_show_clicks_open_the_exact_work_conversation(self):
        request = {'target': {'app': 'work', 'thread_id': THREAD}, 'title': 'Done', 'message': 'work'}
        for activation in ['contentsClicked', 'actionClicked']:
            with self.subTest(activation=activation), patch.object(notify, 'bundled_notifier', return_value='/extension/notifier'), patch.object(notify.subprocess, 'run', side_effect=[
                SimpleNamespace(returncode=0, stdout=json.dumps({'activationType': activation, 'activationValue': 'Show'})),
                SimpleNamespace(returncode=0),
            ]) as run:
                notify.work_notification_worker(request)
                self.assertNotIn('timeout', run.call_args_list[0].kwargs)
                self.assertEqual(run.call_args_list[1].args[0], ['/usr/bin/open', '-b', 'com.openai.codex', f'codex://threads/{THREAD}'])
                self.assertNotIn('shell', run.call_args_list[1].kwargs)

    def test_dismissal_and_timeout_never_open_work(self):
        for activation in ['closed', 'timeout', 'none', 'replied']:
            with self.subTest(activation=activation), patch.object(notify, 'bundled_notifier', return_value='/extension/notifier'), patch.object(notify.subprocess, 'run', return_value=SimpleNamespace(returncode=0, stdout=json.dumps({'activationType': activation}))) as run:
                notify.work_notification_worker({'target': {'app': 'work', 'thread_id': THREAD}, 'title': 'Done', 'message': 'work'})
                self.assertEqual(run.call_count, 1)

    def test_separate_notifications_can_each_open_work(self):
        with patch.object(notify, 'bundled_notifier', return_value='/extension/notifier'), patch.object(notify.subprocess, 'run', side_effect=[
            SimpleNamespace(returncode=0, stdout='{"activationType":"contentsClicked"}'), SimpleNamespace(returncode=0),
            SimpleNamespace(returncode=0, stdout='{"activationType":"actionClicked"}'), SimpleNamespace(returncode=0),
        ]) as run:
            for title in ['First', 'Second']:
                notify.work_notification_worker({'target': {'app': 'work', 'thread_id': THREAD}, 'title': title, 'message': 'work'})
            self.assertEqual(run.call_count, 4)
            first, second = run.call_args_list[0].args[0], run.call_args_list[2].args[0]
            self.assertNotEqual(first[first.index('-group')+1], second[second.index('-group')+1])

    def test_worker_rejects_arbitrary_destinations_before_launching(self):
        with patch.object(notify.subprocess, 'run') as run, self.assertRaises(ValueError):
            notify.work_notification_worker({'target': {'app': 'work', 'thread_id': 'https://example.com'}, 'title': 'Done', 'message': 'work'})
        run.assert_not_called()

    def test_helper_error_never_opens_work(self):
        with patch.object(notify, 'bundled_notifier', return_value='/extension/notifier'), patch.object(notify.subprocess, 'run', return_value=SimpleNamespace(returncode=1, stdout='')) as run:
            notify.work_notification_worker({'target': {'app': 'work', 'thread_id': THREAD}, 'title': 'Done', 'message': 'work'})
            self.assertEqual(run.call_count, 1)

    def test_pid_registry_wins_over_other_windows_global_file(self):
        root = self.root / '.remote-notifier'
        (root / 'sessions').mkdir(parents=True)
        (root / 'sessions/42.json').write_text(json.dumps({'pid': 42, 'port': 1234, 'token': 'correct'}))
        (root / 'session.json').write_text(json.dumps({'pid': 99, 'port': 9999, 'token': 'wrong'}))
        with patch.object(Path, 'home', return_value=self.root):
            endpoint = notify.session_endpoint({'app': 'vscode'}, '/test/work', {}, [12, 42, 1])
        self.assertEqual(endpoint['token'], 'correct')

    def test_vscode_never_falls_back_to_other_window(self):
        root = self.root / '.remote-notifier'
        root.mkdir()
        (root / 'session.json').write_text(json.dumps({'pid': 99, 'port': 9999, 'token': 'wrong'}))
        with patch.object(Path, 'home', return_value=self.root), self.assertRaises(ValueError):
            notify.session_endpoint({'app': 'vscode'}, '/test/work', {}, [12, 42])

    def test_invalid_session_never_launches_anything(self):
        with patch.object(notify.subprocess, 'Popen') as launch:
            with self.assertRaises(ValueError):
                notify.dispatch({**PAYLOAD, 'session_id': 'x; malicious command'})
            launch.assert_not_called()

    def test_dismissal_does_not_need_a_hook_callback_shell(self):
        # Constructing a notification must not open the app before a click.
        with patch.object(notify, 'metadata', return_value={}), patch.dict(os.environ, {'CODEX_NOTIFICATION_APP': 'work'}), patch.object(notify.sys, 'platform', 'darwin'), patch.object(notify, 'bundled_notifier', return_value='/extension/notifier'):
            result = notify.dispatch(PAYLOAD, dry_run=True)
        self.assertEqual(result['transport'], 'bundled-notifier')
        self.assertEqual(result['argv'][0], '/extension/notifier')


if __name__ == '__main__':
    unittest.main()
