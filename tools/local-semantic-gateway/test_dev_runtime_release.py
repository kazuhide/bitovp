import os
import hashlib
from pathlib import Path
import signal
from subprocess import CompletedProcess
import tempfile
import unittest
from unittest.mock import patch
import uuid

from gateway import GatewayError, Store, require_peer_cleanup
from record_runtime_release import OfflineOperator, effective_unit_configuration, main_process_identity
from test_runtime_catalog import entry, target


GATEWAY = 'bitovp-dev-semantic-gateway.service'
BACKEND = 'bitovp-dev-llm-amd.service'


class DevRuntimeReleaseTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve()
        self.lab = self.home / '.local/share/bitovp-llm-lab'
        (self.lab / 'locks').mkdir(parents=True)
        (self.lab / 'locks/inference.lock').touch()
        self.directory = self.home / '.local/share/bitovp-dev/semantic-gateway'
        self.directory.mkdir(parents=True, mode=0o700)
        (self.directory / 'state').mkdir(mode=0o700)
        home = patch('record_runtime_release.Path.home', return_value=self.home)
        home.start()
        self.addCleanup(home.stop)
        self.database = self.directory / 'state/jobs.sqlite3'
        self.store = Store(self.database, dev=True)
        self.job = self.store.submit({
            'organizationId': str(uuid.uuid4()), 'requestKey': str(uuid.uuid4()),
            'stage': 'LOCAL_LEDGER_V1', 'profile': 'amd',
        })[0]['id']
        owner = str(uuid.uuid4())
        self.assertTrue(self.store.claim(self.job, owner))
        self.assertTrue(self.store.finish(self.job, owner, 'FAILED', error_code='RUNTIME_STOP_UNCONFIRMED'))
        self.store.quarantine('amd', 'RUNTIME_STOP_UNCONFIRMED')
        self.original = self.store.details(self.job)
        self.operator = OfflineOperator(self.directory, dev=True)
        self.groups = {unit: f'/user.slice/user-{os.getuid()}.slice/user@{os.getuid()}.service/app.slice/{unit}'
                       for unit in (GATEWAY, BACKEND)}
        self.states = {unit: {'ActiveState': 'active', 'MainPID': str(index + 10000),
                              'ControlGroup': self.groups[unit], 'effectiveConfigHash': 'a' * 64}
                       for index, unit in enumerate(self.groups)}
        self.operator.checked_unit_state = lambda unit: (self.states[unit], {})
        self.operator.unit_hash = lambda unit: 'b' * 64
        self.stopped = []

    def pids(self, group):
        return [int(state['MainPID']) for state in self.states.values()
                if state['ControlGroup'] == group and state['MainPID'] != '0']

    def stop(self, command, **options):
        self.assertEqual(command[:-1], ['systemctl', '--user', 'stop'])
        unit = command[-1]
        if unit == GATEWAY:
            self.assertNotEqual(self.states[BACKEND]['ActiveState'], 'active')
        self.states[unit].update(ActiveState='inactive', MainPID='0', ControlGroup='')
        self.stopped.append(unit)

    def emulate_os(self, *, open_port=None):
        boot_id = str(uuid.uuid4())
        read_text = Path.read_text
        def read(path, *args, **kwargs):
            if str(path) == '/proc/sys/kernel/random/boot_id':
                return boot_id
            return read_text(path, *args, **kwargs)
        boot = patch('record_runtime_release.Path.read_text', read)
        boot.start()
        self.addCleanup(boot.stop)
        for name, kwargs in (
            ('cgroup_pids', {'side_effect': self.pids}),
            ('pid_start_ticks', {'side_effect': lambda pid: 12345 if any(str(pid) == s['MainPID'] for s in self.states.values()) else None}),
            ('main_process_identity', {'return_value': {'mainProcessExeHash': 'c' * 64, 'mainProcessArgvHash': 'd' * 64}}),
            ('listener_present', {'side_effect': lambda port: port == open_port}),
            ('subprocess.run', {'side_effect': self.stop}),
        ):
            mock = patch(f'record_runtime_release.{name}', **kwargs)
            mock.start()
            self.addCleanup(mock.stop)

    def test_recovers_running_units_in_dependency_order_without_rewriting_history(self):
        self.emulate_os()
        receipt = self.operator.recover(self.job)
        self.assertTrue(receipt['result']['quarantineCleared'])
        self.assertEqual(self.stopped, [BACKEND, GATEWAY])
        self.assertEqual(self.store.details(self.job), self.original)
        self.store.recover()
        self.assertEqual(self.store.quarantined_profiles(), [])

    def test_recovers_an_already_stopped_backend_without_restarting_it(self):
        self.states[BACKEND].update(ActiveState='failed', MainPID='0', ControlGroup='')
        self.emulate_os()
        receipt = self.operator.recover(self.job)
        self.assertTrue(receipt['result']['quarantineCleared'])
        self.assertEqual(receipt['proof']['units'][1]['activeState'], 'failed')
        self.assertEqual(self.stopped, [GATEWAY])

    def test_rejects_stopped_unit_with_live_listener_before_issuing_a_stop(self):
        self.states[BACKEND].update(ActiveState='inactive', MainPID='0', ControlGroup='')
        self.emulate_os(open_port=11441)
        with self.assertRaises(GatewayError):
            self.operator.recover(self.job)
        self.assertEqual(self.stopped, [])
        self.assertEqual(self.store.quarantined_profiles(), ['amd'])

    def test_dev_capture_is_not_valid_on_a_production_scoped_store(self):
        self.emulate_os()
        capture = self.operator.capture(self.job)
        with self.assertRaises(GatewayError):
            Store(self.database).load_runtime_capture(capture)
        self.assertEqual(self.store.quarantined_profiles(), ['amd'])

    def test_only_the_dedicated_backend_command_and_port_are_accepted(self):
        unit_path = self.home / '.config/systemd/user' / BACKEND
        binary = self.lab / 'runtime/0.40.14/bin/ollama'
        state = {'LoadState': 'loaded', 'Type': 'simple', 'KillMode': 'control-group',
                 'NeedDaemonReload': 'no', 'DropInPaths': '', 'FragmentPath': str(unit_path),
                 'ExecStart': '{ path=' + str(binary) + ' ; argv[]=' + str(binary) + ' serve ; ignore_errors=no ; }',
                 'Environment': 'OLLAMA_HOST=127.0.0.1:11441', 'EnvironmentFiles': ''}
        unit = 'ExecStart=' + str(binary) + ' serve\n'
        effective_unit_configuration(self.lab, self.directory, unit_path, unit, state, dev=True)
        with self.assertRaises(GatewayError):
            effective_unit_configuration(self.lab, self.directory, unit_path, unit,
                                         {**state, 'Environment': 'OLLAMA_HOST=127.0.0.1:11436'}, dev=True)

    def test_backend_requires_typed_empty_environment_files(self):
        response = CompletedProcess([], 0, 'ActiveState=active\n')
        for fields in ('a(sb) 1 "/tmp/override" false\n', ''):
            with patch('record_runtime_release.subprocess.run', side_effect=[response, CompletedProcess([], 0, fields)]):
                with self.assertRaises(GatewayError):
                    self.operator.unit_state(BACKEND)
        with patch('record_runtime_release.subprocess.run',
                   side_effect=[response, CompletedProcess([], 0, 'a(sb) 0\n')]):
            self.assertEqual(self.operator.unit_state(BACKEND)['EnvironmentFiles'], '')

    def test_selected_legacy_lifecycle_keeps_its_gateway_needed_in_admission_and_recovery(self):
        from runtime_catalog import CatalogEntry
        binary = self.home / 'ollama'
        unit = self.home / '.config/systemd/user' / BACKEND
        unit.parent.mkdir(parents=True)
        unit.write_text(f'[Service]\nExecStart={binary} serve\n')
        binding = CatalogEntry(entry(), dev=True).binding() | {
            'unit': BACKEND, 'port': 11441, 'binaryPath': str(binary)}
        self.operator.binding = binding
        environment = {**binding['selectors'], 'OLLAMA_HOST': '127.0.0.1:11441', 'OLLAMA_NO_CLOUD': '1'}
        state = {'LoadState': 'loaded', 'Type': 'simple', 'KillMode': 'control-group', 'Restart': 'no',
                 'NeedDaemonReload': 'no', 'DropInPaths': '', 'FragmentPath': str(unit),
                 'ExecStart': f'{{ path={binary} ; argv[]={binary} serve ; ignore_errors=no ; }}',
                 'Environment': ' '.join(f'{k}={v}' for k, v in environment.items()), 'EnvironmentFiles': '',
                 'ControlGroup': self.groups[BACKEND], 'BindsTo': GATEWAY}
        probe = self.operator.artifacts
        with patch.object(self.operator, 'unit_state', return_value=state), patch.object(
                probe, 'empty_unit_array', return_value=True), patch.object(
                probe, 'verify_bound_artifacts'), patch.object(probe, 'unit_properties') as read:
            for value in ('no', 'yes', ''):
                read.reset_mock()
                read.return_value = {'StopWhenUnneeded': value}
                if value == 'no':
                    probe.verify_recoverable_unit(BACKEND, binary, state, binding)
                    OfflineOperator.checked_unit_state(self.operator, BACKEND)
                else:
                    with self.assertRaises(ValueError):
                        probe.verify_recoverable_unit(BACKEND, binary, state, binding)
                    with self.assertRaisesRegex(GatewayError, 'OPERATOR_OWNER_MISMATCH'):
                        OfflineOperator.checked_unit_state(self.operator, BACKEND)
                self.assertEqual(len(read.call_args_list), 2)
                self.assertTrue(all(call.args == (GATEWAY, 'StopWhenUnneeded') for call in read.call_args_list))

    def test_bound_runtime_refuses_a_changed_manager_or_process_selector(self):
        from runtime_catalog import CatalogEntry
        binary = self.home / 'ollama'
        binary.write_bytes(b'dev-ollama')
        selected = entry()
        selected['binary'] = {'path': str(binary), 'sha256': hashlib.sha256(binary.read_bytes()).hexdigest()}
        selected['selectors']['LD_LIBRARY_PATH'] = ':'.join(selected['libraryDirectories'])
        binding = CatalogEntry(selected, dev=True).binding()
        unit_path = self.home / '.config/systemd/user' / selected['unit']
        environment = {**selected['selectors'], 'OLLAMA_HOST': '127.0.0.1:11443', 'OLLAMA_NO_CLOUD': '1'}
        state = {'LoadState': 'loaded', 'Type': 'simple', 'KillMode': 'control-group', 'Restart': 'no',
                 'NeedDaemonReload': 'no', 'DropInPaths': '', 'FragmentPath': str(unit_path),
                 'ExecStart': f'{{ path={binary} ; argv[]={binary} serve ; ignore_errors=no ; }}',
                 'Environment': ' '.join(f'{k}={v}' for k, v in environment.items()), 'EnvironmentFiles': ''}
        unit = f'ExecStart={binary} serve\n'
        configuration = effective_unit_configuration(self.lab, self.directory, unit_path, unit, state,
                                                     dev=True, binding=binding)
        without_library_path = {key: value for key, value in environment.items() if key != 'LD_LIBRARY_PATH'}
        sibling = 'bitovp-dev-llm-qwen-nvidia-cuda.service'
        for changed in ({'Environment': ' '.join(f'{k}={v}' for k, v in without_library_path.items())},
                        {'BoundBy': sibling}, {'PropagatesStopTo': sibling},
                        {'BoundBy': 'inference-pair.target'}, {'OnFailure': 'inference-pair.target'},
                        {'ExecStop': '{ path=/opt/ollama/bin/shutdown-fixture ; }'}, {'Restart': 'always'}):
            with self.subTest(changed=changed), self.assertRaises(GatewayError):
                effective_unit_configuration(self.lab, self.directory, unit_path, unit, {**state, **changed},
                                             dev=True, binding=binding)
        with self.assertRaises(GatewayError):
            effective_unit_configuration(self.lab, self.directory, unit_path, unit,
                                         {**state, 'Environment': state['Environment'].replace(
                                             'GGML_VK_VISIBLE_DEVICES=0', 'GGML_VK_VISIBLE_DEVICES=1')},
                                         dev=True, binding=binding)
        proc = self.home / 'proc'
        folder = proc / '23'
        folder.mkdir(parents=True)
        (folder / 'exe').symlink_to(binary)
        (folder / 'cmdline').write_bytes(str(binary).encode() + b'\0serve\0')
        for process in (folder, proc / 'self'):
            (process / 'ns').mkdir(parents=True)
            (process / 'ns/mnt').symlink_to('mnt:[20]')
        def write_env(env):
            (folder / 'environ').write_bytes(b'\0'.join(f'{k}={v}'.encode() for k, v in env.items()) + b'\0')
        write_env(environment)
        self.assertEqual(main_process_identity(23, configuration, proc)['mainProcessExeHash'],
                         selected['binary']['sha256'])
        write_env({**environment, 'GGML_VK_VISIBLE_DEVICES': '1'})
        with self.assertRaises(GatewayError):
            main_process_identity(23, configuration, proc)
        write_env(without_library_path)
        with self.assertRaises(GatewayError):
            main_process_identity(23, configuration, proc)
        write_env(environment)
        (folder / 'ns/mnt').unlink()
        (folder / 'ns/mnt').symlink_to('mnt:[21]')
        with self.assertRaises(GatewayError):
            main_process_identity(23, configuration, proc)

    def test_selected_recovery_verifies_and_stops_only_the_retained_backend(self):
        selected_unit = 'bitovp-dev-llm-qwen-amd-vulkan.service'
        binary = self.lab / 'runtime/0.40.21/bin/ollama'
        with self.store.connection() as db:
            db.execute('DELETE FROM jobs')
            db.execute('DELETE FROM runtime_quarantines')
        from runtime_catalog import CatalogEntry
        definition = entry('qwen-amd-vulkan', unit=selected_unit)
        definition['binary'] = {'path': str(binary), 'sha256': 'c' * 64}
        definition['allowedModels'] = [{'name': 'qwen4:32b-q8_0', 'digest': 'a' * 64}]
        data = {'organizationId': str(uuid.uuid4()), 'requestKey': str(uuid.uuid4()),
                'stage': 'LOCAL_LEDGER_V1', 'profile': 'amd',
                'target': target(definition)}
        binding = CatalogEntry(definition, dev=True).binding()
        job = self.store.submit(data, runtime_binding=binding)[0]['id']
        owner = str(uuid.uuid4())
        self.assertTrue(self.store.claim(job, owner))
        self.assertTrue(self.store.finish(job, owner, 'FAILED', error_code='RUNTIME_STOP_UNCONFIRMED'))
        self.store.quarantine('amd', 'RUNTIME_STOP_UNCONFIRMED')
        def peer_files():
            return {path.name: path.read_bytes() for path in self.database.parent.glob(self.database.name + '*')}

        with self.store.connection() as db:
            db.execute('PRAGMA journal_mode=DELETE')
        blocked = peer_files()
        with self.assertRaisesRegex(GatewayError, 'RUNTIME_QUARANTINED'):
            require_peer_cleanup(self.database, dev=True)
        self.assertEqual(peer_files(), blocked)
        original = self.store.details(job)
        self.states[selected_unit] = {**self.states[BACKEND], 'MainPID': '10002',
                                      'ControlGroup': self.groups[BACKEND].replace(BACKEND, selected_unit)}
        active_sibling = 'bitovp-dev-llm-qwen-nvidia-cuda.service'
        inactive_sibling = 'bitovp-dev-llm-unused-amd.service'
        self.states[active_sibling] = {**self.states[BACKEND], 'MainPID': '10003',
                                       'ControlGroup': self.groups[BACKEND].replace(BACKEND, active_sibling)}
        self.states[inactive_sibling] = {**self.states[BACKEND], 'MainPID': '0',
                                         'ActiveState': 'inactive', 'ControlGroup': ''}
        untouched = {name: state.copy() for name, state in self.states.items() if name != selected_unit}
        self.emulate_os()
        argv_hash = hashlib.sha256((str(binary) + '\0serve\0').encode()).hexdigest()
        def identity(pid, _configuration):
            return {'mainProcessExeHash': 'c' * 64, 'mainProcessArgvHash': argv_hash if pid == 10002 else 'd' * 64}
        def stop_captured_process(_descriptor, signum):
            self.assertEqual(signum, signal.SIGTERM)
            self.states[selected_unit].update(ActiveState='inactive', MainPID='0', ControlGroup='')
        fd = os.open(os.devnull, os.O_RDONLY)
        self.addCleanup(lambda: self.close_if_open(fd))
        with patch('record_runtime_release.main_process_identity', side_effect=identity), patch(
                'os.pidfd_open', return_value=fd, create=True) as open_pid, patch(
                'signal.pidfd_send_signal', side_effect=stop_captured_process, create=True) as send_signal:
            receipt = self.operator.recover(job)
            open_pid.assert_called_once_with(10002)
            send_signal.assert_called_once_with(fd, signal.SIGTERM)
        self.assertTrue(receipt['result']['quarantineCleared'])
        self.assertEqual(self.stopped, [])
        self.assertEqual([unit['unitName'] for unit in receipt['proof']['units']], [selected_unit])
        self.assertEqual({name: self.states[name] for name in untouched}, untouched)
        self.assertEqual(self.store.details(job), original)
        self.store.recover()
        self.assertEqual(self.store.quarantined_profiles(), [])
        with self.store.connection() as db:
            db.execute('PRAGMA journal_mode=DELETE')
        saved = peer_files()
        require_peer_cleanup(self.database, dev=True)
        self.assertEqual(peer_files(), saved)
        self.assertNotIn(self.database.name + '-wal', saved)

    @staticmethod
    def close_if_open(fd):
        try:
            os.close(fd)
        except OSError:
            pass

    def test_selected_recovery_rechecks_the_retained_driver_before_stopping(self):
        from runtime_catalog import CatalogEntry
        selected = entry()
        binary = self.home / 'ollama'
        backend = self.home / 'libggml-vulkan.so'
        icd = self.home / 'radeon.json'
        driver = self.home / 'libvulkan_radeon.so'
        icd.write_text('{"ICD":{"library_path":"' + str(driver) + '"}}')
        for artifact in (binary, backend, driver):
            artifact.write_text(artifact.name)
        binary.chmod(0o700)
        def pin(artifact):
            return {'path': str(artifact), 'sha256': hashlib.sha256(artifact.read_bytes()).hexdigest()}
        selected['binary'] = pin(binary)
        selected['libraries'] = [pin(backend), pin(icd), pin(driver)]
        selected['libraryDirectories'] = [str(self.home)]
        selected['selectors']['VK_DRIVER_FILES'] = str(icd)
        self.operator.binding = CatalogEntry(selected, dev=True).binding()
        unit = self.home / '.config/systemd/user' / selected['unit']
        unit.parent.mkdir(parents=True)
        unit.write_text(f'[Service]\nExecStart={binary} serve\n')
        environment = {**selected['selectors'], 'OLLAMA_HOST': '127.0.0.1:11443', 'OLLAMA_NO_CLOUD': '1'}
        state = {'LoadState': 'loaded', 'Type': 'simple', 'KillMode': 'control-group', 'Restart': 'no',
                 'NeedDaemonReload': 'no', 'DropInPaths': '', 'FragmentPath': str(unit),
                 'ExecStart': f'{{ path={binary} ; argv[]={binary} serve ; ignore_errors=no ; }}',
                 'Environment': ' '.join(f'{k}={v}' for k, v in environment.items()), 'EnvironmentFiles': ''}
        with patch.object(self.operator, 'unit_state', return_value=state):
            OfflineOperator.checked_unit_state(self.operator, selected['unit'])
            icd.write_text('{"ICD":{"library_path":"/modified/libvulkan_radeon.so"}}')
            with self.assertRaisesRegex(GatewayError, 'OPERATOR_OWNER_MISMATCH'):
                OfflineOperator.checked_unit_state(self.operator, selected['unit'])
