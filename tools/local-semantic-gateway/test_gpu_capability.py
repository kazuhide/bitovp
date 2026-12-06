"""Local filesystem/subprocess fixtures only; never execute a runtime or contact a GPU."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

import gpu_capability
from gpu_capability import RuntimeGpuCapability


class RuntimeGpuCapabilityTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.base, self.proc = self.root / 'lab', self.root / 'proc'
        self.binary = self.base / 'runtime/0.40.14/bin/ollama'
        self.library = self.base / 'runtime/0.40.14/lib/ollama/cuda_v13/libggml-cuda.so'
        for file in (self.binary, self.library):
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b'pinned-fixture')
        self.binary.chmod(0o700)
        self.pid = self.proc / '123'
        (self.pid / 'fd').mkdir(parents=True)
        (self.pid / 'exe').symlink_to(self.binary)
        (self.pid / 'fd/9').symlink_to('socket:[987]')
        (self.pid / 'cmdline').write_bytes(str(self.binary).encode() + b'\0serve\0')
        (self.pid / 'stat').write_text('123 (ollama) S ' + '0 ' * 19 + '77')
        (self.proc / 'net').mkdir()
        (self.proc / 'net/tcp').write_text('header\n 0: 0100007F:2CAB 00000000:0000 0A 0 0 0 1000 0 987\n')
        for name in ('mnt', 'user'):
            (self.pid / 'ns').mkdir(exist_ok=True)
            (self.proc / 'self/ns').mkdir(parents=True, exist_ok=True)
            (self.pid / 'ns' / name).symlink_to(name + ':[1]')
            (self.proc / 'self/ns' / name).symlink_to(name + ':[1]')
        status = f'Uid:\t{os.getuid()} {os.getuid()} {os.getuid()} {os.getuid()}\nGid:\t{os.getgid()} {os.getgid()} {os.getgid()} {os.getgid()}\nGroups:\t1 2\nCapEff:\t0000000000000000\nSeccomp:\t0\n'
        for folder in (self.pid, self.proc / 'self'):
            (folder / 'status').write_text(status)
            (folder / 'attr').mkdir()
            (folder / 'attr/current').write_text('unconfined\n')
        self.device_policy = 'auto'
        self.device_allow_response = 'a(ss) 0\n'
        self.env = {'OLLAMA_HOST': '127.0.0.1:11435', 'OLLAMA_NO_CLOUD': '1',
                    'CUDA_VISIBLE_DEVICES': 'GPU-11111111-1111-4111-8111-111111111111',
                    'ROCR_VISIBLE_DEVICES': '-1', 'HIP_VISIBLE_DEVICES': '-1',
                    'OLLAMA_VULKAN': '0', 'GGML_VK_VISIBLE_DEVICES': '-1', 'OLLAMA_IGPU_ENABLE': '0'}
        self.write_env()
        self.run = Mock(side_effect=self.command)
        self.devices = [{'library': 'CUDA', 'name': 'CUDA0', 'index': 0,
                         'index_matches_backend': True, 'total_memory': 16_000, 'free_memory': 10_000}]
        self.pins = patch.multiple('gpu_capability', RUNTIME_SHA256=hashlib.sha256(b'pinned-fixture').hexdigest(),
                                  BACKEND_PINS={'nvidia': ('cuda_v13', 'libggml-cuda.so', hashlib.sha256(b'pinned-fixture').hexdigest())})
        self.pins.start()
        self.addCleanup(self.pins.stop)
        self.gate = RuntimeGpuCapability(self.base, proc=self.proc, run=self.run, now=lambda: 1000)

    def write_env(self):
        (self.pid / 'environ').write_bytes(b'\0'.join((k + '=' + v).encode() for k, v in self.env.items()))

    def test_dev_amd_requires_the_dedicated_unit_and_listener(self):
        dev_port = 11441
        self.env.update(OLLAMA_HOST=f'127.0.0.1:{dev_port}', OLLAMA_IGPU_ENABLE='1',
                        CUDA_VISIBLE_DEVICES='-1', ROCR_VISIBLE_DEVICES='0', HIP_VISIBLE_DEVICES='0')
        self.write_env()
        listener = self.proc / 'net/tcp'
        listener.write_text(f'header\n 0: 0100007F:{dev_port:04X} 00000000:0000 0A 0 0 0 1000 0 987\n')
        runtime = RuntimeGpuCapability(self.base, proc=self.proc, run=self.run,
                                       targets=gpu_capability.DEV_RUNTIME_TARGETS)
        self.run.side_effect = [subprocess.CompletedProcess([], 0, 'MainPID=123\nDevicePolicy=auto\n', ''),
                                subprocess.CompletedProcess([], 0, 'a(ss) 0\n', '')] * 2
        with patch.dict('gpu_capability.BACKEND_PINS', {'amd': ('rocm_v7_2', 'libggml-hip.so', '0' * 64)}):
            self.assertEqual(runtime.process('amd', self.binary)[0], self.pid)
        self.assertEqual(self.run.call_args_list[0].args[0][3], 'bitovp-dev-llm-amd.service')
        self.assertEqual(self.run.call_args_list[1].args[0][4],
                         '/org/freedesktop/systemd1/unit/bitovp_2ddev_2dllm_2damd_2eservice')
        listener.write_text('header\n 0: 0100007F:2CAC 00000000:0000 0A 0 0 0 1000 0 987\n')
        with self.assertRaisesRegex(ValueError, 'listener mismatch'):
            runtime.process('amd', self.binary)

    def test_catalog_unit_requires_recoverable_environment_and_independent_lifecycle(self):
        from runtime_catalog import CatalogEntry
        from test_runtime_catalog import entry
        row = entry()
        entry_port = row['port']
        settings = CatalogEntry(row, dev=True)
        unit = self.root / '.config/systemd/user' / settings.unit
        unit.parent.mkdir(parents=True)
        unit.write_text(f'[Service]\nExecStart={self.binary} serve\n')
        environment = {**settings.selectors, 'OLLAMA_HOST': f'127.0.0.1:{entry_port}', 'OLLAMA_NO_CLOUD': '1'}
        self.env = environment
        self.write_env()
        (self.proc / 'net/tcp').write_text(f'header\n 0: 0100007F:{entry_port:04X} 00000000:0000 0A 0 0 0 1000 0 987\n')
        for path in (self.pid, self.proc / 'self'):
            (path / 'ns/net').symlink_to('net:[1]')
        group = f'/user.slice/user-{os.getuid()}.slice/user@{os.getuid()}.service/app.slice/{settings.unit}'
        properties = {'MainPID': '123', 'DevicePolicy': 'auto', 'ControlGroup': group, 'KillMode': 'control-group',
                      'Restart': 'no', 'Requires': 'basic.target app.slice', 'BindsTo': '',
                      'WantedBy': 'default.target', 'Conflicts': 'shutdown.target',
                      'LoadState': 'loaded', 'Type': 'simple', 'NeedDaemonReload': 'no', 'DropInPaths': '',
                      'FragmentPath': str(unit), 'Environment': ' '.join(f'{key}={value}' for key, value in environment.items()),
                      'ExecStart': f'{{ path={self.binary} ; argv[]={self.binary} serve ; ignore_errors=no ; }}'}
        runtime = RuntimeGpuCapability(self.base, proc=self.proc, run=self.run,
                                       catalog=settings, targets={'amd': (entry_port, settings.unit)})
        gateway_unit = 'bitovp-dev-semantic-gateway.service'
        sibling = 'bitovp-dev-llm-qwen-nvidia-cuda.service'
        intermediary = 'inference-pair.target'
        with patch.object(Path, 'home', return_value=self.root):
            for changed, files in (({}, 'a(sb) 0'), ({}, 'a(sb) 1 "/tmp/selectors" false'),
                                   ({'WantedBy': gateway_unit}, 'a(sb) 0'),
                                   ({'BindsTo': gateway_unit}, 'a(sb) 0'),
                                   ({'BindsTo': sibling}, 'a(sb) 0'),
                                   ({'BoundBy': sibling}, 'a(sb) 0'),
                                   ({'ConsistsOf': sibling}, 'a(sb) 0'),
                                   ({'BoundBy': intermediary}, 'a(sb) 0'),
                                   ({'BindsTo': intermediary}, 'a(sb) 0'),
                                   ({'Requires': 'basic.target app.slice ' + intermediary}, 'a(sb) 0'),
                                   ({'OnSuccess': intermediary}, 'a(sb) 0'),
                                   ({'ExecStopPost': '{ path=/opt/ollama/bin/shutdown-fixture ; }'}, 'a(sb) 0'),
                                   ({'FailureAction': 'exit'}, 'a(sb) 0'),
                                   ({'Environment': properties['Environment'] + ' LD_LIBRARY_PATH=/opt/ollama/lib'}, 'a(sb) 0'),
                                   ({'Environment': properties['Environment'].replace('GGML_VK_VISIBLE_DEVICES=0',
                                                                                     'GGML_VK_VISIBLE_DEVICES=1')}, 'a(sb) 0')):
                with self.subTest(changed=changed, files=files):
                    unit_state = '\n'.join(f'{key}={value}' for key, value in (properties | changed).items())
                    def show(args, **_kwargs):
                        value = {'EnvironmentFiles': files, 'DeviceAllow': 'a(ss) 0'}.get(args[-1], unit_state)
                        return subprocess.CompletedProcess(args, 0, value)
                    self.run.side_effect = show
                    if changed or files != 'a(sb) 0':
                        with self.assertRaises(ValueError):
                            runtime.process('amd', self.binary)
                    else:
                        self.assertEqual(runtime.process('amd', self.binary)[0], self.pid)

    def command(self, args, **kwargs):
        if args[0] == '/usr/bin/systemctl':
            profile = 'nvidia' if self.env['OLLAMA_HOST'].endswith('11435') else 'amd'
            self.assertEqual(args, ['/usr/bin/systemctl', '--user', 'show', f'bitovp-llm-{profile}.service',
                                    '--property=MainPID,DevicePolicy', '--no-pager'])
            return subprocess.CompletedProcess(args, 0, f'MainPID=123\nDevicePolicy={self.device_policy}\n', '')
        if args[0] == '/usr/bin/busctl':
            profile = 'nvidia' if self.env['OLLAMA_HOST'].endswith('11435') else 'amd'
            self.assertEqual(args, ['/usr/bin/busctl', '--user', 'get-property', 'org.freedesktop.systemd1',
                                    f'/org/freedesktop/systemd1/unit/bitovp_2dllm_2d{profile}_2eservice',
                                    'org.freedesktop.systemd1.Service', 'DeviceAllow'])
            self.assertEqual(kwargs, {'check': True, 'capture_output': True, 'text': True, 'timeout': 1})
            return subprocess.CompletedProcess(args, 0, self.device_allow_response, '')
        self.assertEqual(args, [str(self.binary), 'gpu-discover', '--lib-dir', str(self.library.parent.parent),
                                '--lib-dir', str(self.library.parent)])
        self.assertEqual(kwargs['env']['CUDA_VISIBLE_DEVICES'], self.env['CUDA_VISIBLE_DEVICES'])
        self.assertLessEqual(kwargs['timeout'], 3)
        return subprocess.CompletedProcess(args, 0, json.dumps({'devices': self.devices}), '')

    def test_cold_runtime_uses_same_pinned_backend_without_loading_a_model(self):
        result = self.gate.read('nvidia')
        self.assertEqual(result['backend'], 'CUDA')
        self.assertEqual(result['observedAt'], 1_000_000)
        self.assertEqual(result['method'], 'OLLAMA_NATIVE_DISCOVERY')
        self.assertNotIn('model', json.dumps([call.args for call in self.run.call_args_list]))

    def test_inventory_retains_verified_hardware_labels_without_changing_gpu_proof(self):
        self.devices[0]['description'] = 'NVIDIA GeForce RTX 5090'
        devices, proof, model = self.gate.inventory('nvidia', lambda: True)
        self.assertEqual(devices, [{'id': 'CUDA0', 'name': 'NVIDIA GeForce RTX 5090'}])
        self.assertTrue(model)
        self.assertEqual(proof, self.gate.read('nvidia'))
        self.assertNotIn('devices', proof)
        self.devices[0]['description'] = '/a/private/runtime/file'
        devices, _, _ = self.gate.inventory('nvidia', lambda: False)
        self.assertEqual(devices, [{'id': 'CUDA0'}])

    def test_inventory_discovery_holds_the_shared_lock_but_metadata_does_not(self):
        lock = threading.Lock()
        def check_command(args, **kwargs):
            if args[0] == str(self.binary):
                self.assertTrue(lock.locked())
            return self.command(args, **kwargs)
        self.run.side_effect = check_command

        def validate_model():
            self.assertTrue(lock.acquire(blocking=False))
            lock.release()
            return True

        self.assertIsNotNone(self.gate.inventory('nvidia', validate_model, discovery_lock=lock))

    def test_inventory_does_not_accept_metadata_after_runtime_replacement(self):
        def replace_runtime_after_metadata():
            (self.pid / 'stat').write_text('123 (ollama) S ' + '1 ' * 22)
            return True

        self.assertIsNone(self.gate.inventory('nvidia', replace_runtime_after_metadata))

    def fake_static_legacy_unit(self):
        unit = self.root / '.config/systemd/user/bitovp-llm-nvidia.service'
        unit.parent.mkdir(parents=True)
        unit.write_text(f'[Service]\nExecStart={self.binary} serve\n')
        self.legacy_env_files = 'a(sb) 0'
        self.legacy_restart = 'no'
        self.legacy_group = f'/user.slice/user-{os.getuid()}.slice/user@{os.getuid()}.service/app.slice/{unit.name}'
        def show(args, **kwargs):
            if args[-1] == 'EnvironmentFiles':
                return subprocess.CompletedProcess(args, 0, self.legacy_env_files)
            if args[0] == '/usr/bin/systemctl' and any('FragmentPath' in arg for arg in args):
                fields = {'MainPID': '123', 'KillMode': 'control-group', 'LoadState': 'loaded', 'Type': 'simple',
                          'ControlGroup': self.legacy_group, 'Restart': self.legacy_restart,
                          'NeedDaemonReload': 'no', 'DropInPaths': '', 'FragmentPath': str(unit),
                          'Environment': ' '.join(f'{key}={value}' for key, value in self.env.items()),
                          'ExecStart': f'{{ path={self.binary} ; argv[]={self.binary} serve ; ignore_errors=no ; }}'}
                return subprocess.CompletedProcess(args, 0, '\n'.join(f'{key}={value}' for key, value in fields.items()))
            return self.command(args, **kwargs)
        self.run.side_effect = show
        return patch.object(Path, 'home', return_value=self.root)

    def test_legacy_binding_survives_a_restart_but_changes_with_the_gpu_selector(self):
        with self.fake_static_legacy_unit():
            listener, binding = self.gate.legacy_identity('nvidia')
            (self.pid / 'stat').write_text('123 (ollama) S ' + '0 ' * 18 + '78')
            new_listener, restarted = self.gate.legacy_identity('nvidia')
            self.assertNotEqual(new_listener, listener)
            self.assertEqual(restarted, binding)
            self.env['CUDA_VISIBLE_DEVICES'] = 'GPU-22222222-2222-4222-8222-222222222222'
            self.write_env()
            _, moved = self.gate.legacy_identity('nvidia')
            self.assertNotEqual(moved['identity'], binding['identity'])

    def test_legacy_environmentfile_remains_usable_by_default_but_is_not_selectable(self):
        with self.fake_static_legacy_unit():
            self.legacy_env_files = 'a(sb) 1 "/tmp/selectors" false'
            self.assertEqual(self.gate.inventory('nvidia', lambda: True)[1]['backend'], 'CUDA')
            self.assertIsNone(self.gate.inventory('nvidia', lambda: [], include_binding=True))
            with self.assertRaises(ValueError):
                self.gate.legacy_identity('nvidia')

    def test_selected_legacy_binding_distinguishes_its_actual_library_search_path(self):
        with self.fake_static_legacy_unit():
            _, baseline = self.gate.legacy_identity('nvidia')
            self.env['LD_LIBRARY_PATH'] = ':'.join(baseline['libraryDirectories'])
            self.write_env()
            _, updated = self.gate.legacy_identity('nvidia')
            self.assertEqual(updated['selectors']['LD_LIBRARY_PATH'], self.env['LD_LIBRARY_PATH'])
            self.assertNotEqual(updated['identity'], baseline['identity'])

    def test_legacy_unit_outside_the_recovery_cgroup_is_only_available_as_default(self):
        with self.fake_static_legacy_unit():
            self.legacy_group = self.legacy_group.replace('/app.slice/', '/llm.slice/')
            self.assertEqual(self.gate.inventory('nvidia', lambda: True)[1]['backend'], 'CUDA')
            self.assertIsNone(self.gate.inventory('nvidia', lambda: [], include_binding=True))

    def test_only_the_expected_legacy_dev_gateway_links_are_permitted(self):
        from runtime_catalog import verify_runtime_lifecycle
        legacy = 'bitovp-dev-llm-amd.service'
        gateway = 'bitovp-dev-semantic-gateway.service'
        properties = {'Restart': 'no', 'Requires': 'basic.target app.slice', 'BindsTo': gateway,
                      'WantedBy': 'default.target ' + gateway, 'Conflicts': 'shutdown.target'}
        verify_runtime_lifecycle(legacy, properties)
        for changed in ({'BindsTo': 'bitovp-semantic-gateway.service'}, {'BoundBy': gateway},
                        {'BindsTo': gateway + ' inference-pair.target'}, {'RestartForceExitStatus': 'SIGTERM'}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                verify_runtime_lifecycle(legacy, properties | changed)

    def test_always_restarting_legacy_unit_remains_an_implicit_default_only(self):
        with self.fake_static_legacy_unit():
            self.legacy_restart = 'always'
            self.assertEqual(self.gate.inventory('nvidia', lambda: True)[1]['backend'], 'CUDA')
            self.assertIsNone(self.gate.inventory('nvidia', lambda: [], include_binding=True))
            with self.assertRaises(ValueError):
                self.gate.legacy_identity('nvidia')

    def nvidia_information(self):
        (self.proc / 'devices').write_text('Character devices:\n195 nvidia-frontend\n\nBlock devices:\n')
        info = self.proc / 'driver/nvidia/gpus/0000:01:00.0/information'
        info.parent.mkdir(parents=True, exist_ok=True)
        info.write_text('GPU UUID: ' + self.env['CUDA_VISIBLE_DEVICES'] + '\nDevice Minor: 0\n')
        return info

    def test_passive_nvidia_observation_checks_selected_device_without_discovery(self):
        self.nvidia_information()
        with patch.object(self.gate, 'device_access', return_value=True) as access:
            result = self.gate.inspect('nvidia')
        self.assertEqual(result, {'version': 'bitovp-runtime-gpu-capability-v1', 'profile': 'nvidia',
                                 'method': 'PASSIVE_DEVICE_ACCESS', 'backend': 'CUDA', 'observedAt': 1_000_000})
        self.assertEqual(access.call_args_list, [
            unittest.mock.call(Path('/dev/nvidia0'), device_number=os.makedev(195, 0)),
            unittest.mock.call(Path('/dev/nvidiactl'), device_number=os.makedev(195, 255))])
        self.assertFalse(any(call.args[0][0] == str(self.binary) for call in self.run.call_args_list))

    def test_passive_nvidia_requires_matching_kernel_uuid_and_device_access(self):
        info = self.nvidia_information()
        with patch.object(self.gate, 'device_access', return_value=False):
            self.assertIsNone(self.gate.inspect('nvidia'))
        for contents in ['GPU UUID: GPU-other\nDevice Minor: 0\n',
                         'GPU UUID: ' + self.env['CUDA_VISIBLE_DEVICES'] + '\nDevice Minor: unknown\n',
                         'GPU UUID: ' + self.env['CUDA_VISIBLE_DEVICES'] + '\nDevice Minor: 256\n']:
            info.write_text(contents)
            with patch.object(self.gate, 'device_access', return_value=True):
                self.assertIsNone(self.gate.inspect('nvidia'))

    def test_passive_metadata_never_borrows_a_cached_native_observation(self):
        self.assertIsNotNone(self.gate.read('nvidia'))
        self.assertIsNone(self.gate.inspect('nvidia'))

    def test_device_access_rejects_a_regular_file_without_opening_it(self):
        self.assertFalse(self.gate.device_access(self.binary, device_number=os.makedev(195, 0)))

    def test_character_device_must_match_the_complete_registered_device_number(self):
        null = Path('/dev/null')
        self.assertFalse(self.gate.device_access(null, device_number=os.makedev(511, 0)))
        self.assertTrue(self.gate.device_access(null, device_number=null.stat().st_rdev))

    def test_passive_amd_requires_kfd_and_all_candidate_render_access(self):
        real_device_access = self.gate.device_access
        self.library = self.library.parent.parent / 'rocm_v7_2/libggml-hip.so'
        self.library.parent.mkdir()
        self.library.write_bytes(b'pinned-fixture')
        self.env.update(OLLAMA_HOST='127.0.0.1:11436', CUDA_VISIBLE_DEVICES='-1',
                        ROCR_VISIBLE_DEVICES='0', HIP_VISIBLE_DEVICES='0', OLLAMA_IGPU_ENABLE='1')
        self.write_env()
        (self.proc / 'net/tcp').write_text('header\n 0: 0100007F:2CAC 00000000:0000 0A 0 0 0 1000 0 987\n')
        self.gate.sysfs = self.root / 'sys'
        node = self.gate.sysfs / 'class/kfd/kfd/topology/nodes/1'
        node.mkdir(parents=True)
        (node / 'gpu_id').write_text('12345\n')
        (node / 'properties').write_text('drm_render_minor 128\n')
        (node.parent.parent.parent / 'dev').write_text('511:0\n')
        device = self.gate.sysfs / 'class/drm/renderD128/device'
        device.mkdir(parents=True)
        (device / 'vendor').write_text('0x1002\n')
        (device.parent / 'dev').write_text('226:128\n')
        driver = self.gate.sysfs / 'bus/pci/drivers/amdgpu'
        driver.mkdir(parents=True)
        (device / 'driver').symlink_to(driver)
        with patch.dict('gpu_capability.BACKEND_PINS', {'amd': ('rocm_v7_2', 'libggml-hip.so', hashlib.sha256(b'pinned-fixture').hexdigest())}), \
                patch.object(self.gate, 'device_access', return_value=True):
            result = self.gate.inspect('amd')
            self.assertEqual((result['method'], result['backend']), ('PASSIVE_DEVICE_ACCESS', 'ROCm'))
            with patch.object(self.gate, 'device_access', return_value=False):
                self.assertIsNone(self.gate.inspect('amd'))
            (node / 'gpu_id').write_text('0\n')
            self.assertIsNone(self.gate.inspect('amd'))
            (node / 'gpu_id').write_text('12345\n')
            (device / 'vendor').write_text('0x10de\n')
            self.assertIsNone(self.gate.inspect('amd'))
            (device / 'vendor').write_text('0x1002\n')
            self.gate.devices = self.root / 'devices'
            self.gate.devices.mkdir()
            (self.gate.devices / 'kfd').symlink_to('/dev/null')
            def wrong_kfd(path, **kwargs):
                return True if path.name.startswith('renderD') else real_device_access(path, **kwargs)
            with patch.object(self.gate, 'device_access', side_effect=wrong_kfd):
                self.assertIsNone(self.gate.inspect('amd'), 'an unrelated character device is not KFD')
        self.assertFalse(any(call.args[0][0] == str(self.binary) for call in self.run.call_args_list))

    def test_cold_amd_requires_backend_enumeration_not_only_sysfs_metadata(self):
        self.library = self.library.parent.parent / 'rocm_v7_2/libggml-hip.so'
        self.library.parent.mkdir()
        self.library.write_bytes(b'pinned-fixture')
        self.env.update(OLLAMA_HOST='127.0.0.1:11436', CUDA_VISIBLE_DEVICES='-1',
                        ROCR_VISIBLE_DEVICES='0', HIP_VISIBLE_DEVICES='0', OLLAMA_IGPU_ENABLE='1')
        self.write_env()
        (self.proc / 'net/tcp').write_text('header\n 0: 0100007F:2CAC 00000000:0000 0A 0 0 0 1000 0 987\n')
        self.devices = [{**self.devices[0], 'library': 'ROCm', 'name': 'ROCm0'}]
        with patch.dict('gpu_capability.BACKEND_PINS', {'amd': ('rocm_v7_2', 'libggml-hip.so', hashlib.sha256(b'pinned-fixture').hexdigest())}):
            self.assertEqual(self.gate.read('amd')['backend'], 'ROCm')
            self.devices[0].pop('name')
            self.assertIsNone(self.gate.read('amd'))

    def test_cpu_unknown_driver_only_and_empty_memory_never_prove_usable_gpu(self):
        good = self.devices[0]
        for devices in ([], [{'library': 'CPU', 'total_memory': 100}],
                        [{**good, 'name': ''}], [{**good, 'index_matches_backend': False}],
                        [{**good, 'free_memory': 0}], [{**good, 'library': 'ROCm'}]):
            with self.subTest(devices=devices):
                self.devices = devices
                self.assertIsNone(self.gate.read('nvidia'))

    def test_stopped_unowned_listener_and_cpu_forced_profile_fail_closed(self):
        for key, value in [('CUDA_VISIBLE_DEVICES', '-1'), ('OLLAMA_LLM_LIBRARY', 'cpu'), ('OLLAMA_NO_CLOUD', '0')]:
            with self.subTest(key=key):
                old = dict(self.env)
                self.env[key] = value
                self.write_env()
                self.assertIsNone(self.gate.read('nvidia'))
                self.env = old
        self.write_env()
        (self.pid / 'fd/9').unlink()
        self.assertIsNone(self.gate.read('nvidia'))
        self.run.side_effect = subprocess.TimeoutExpired('fixture', 1)
        self.assertIsNone(self.gate.read('nvidia'))

    def test_changed_pinned_binary_or_backend_is_rejected(self):
        for file in (self.binary, self.library):
            file.write_bytes(b'changed')
            self.assertIsNone(self.gate.read('nvidia'))
            file.write_bytes(b'pinned-fixture')

    def test_runtime_cannot_borrow_gateway_gpu_permissions(self):
        original = (self.pid / 'status').read_text()
        for status in (original.replace('Seccomp:\t0', 'Seccomp:\t2'), original.replace('Groups:\t1 2', 'Groups:\t1')):
            (self.pid / 'status').write_text(status)
            self.assertIsNone(self.gate.read('nvidia'))
        (self.pid / 'status').write_text(original)
        (self.pid / 'attr/current').write_text('restricted-runtime\n')
        self.assertIsNone(self.gate.read('nvidia'))
        (self.pid / 'attr/current').write_text('unconfined\n')
        self.device_policy = 'closed'
        self.assertIsNone(self.gate.read('nvidia'))
        self.device_policy, self.device_allow_response = 'auto', 'a(ss) 1 "/dev/another-device" "rw"'
        self.assertIsNone(self.gate.read('nvidia'))

    def test_typed_empty_device_policy_is_required_when_systemctl_omits_empty_property(self):
        # systemctl show on supported Ubuntu omits DeviceAllow even with --all.
        # Only D-Bus' explicit typed empty array establishes no device allowlist.
        self.assertIsNotNone(self.gate.read('nvidia'))
        for response in ('', 'a(ss)', 'as 0', 'a(ss) 0 trailing', 'a(ss) 1 "/dev/dri/renderD128" "rw"'):
            with self.subTest(response=response):
                self.device_allow_response = response
                self.assertIsNone(self.gate.read('nvidia'))

    def test_runtime_namespace_and_pid_replacement_cannot_borrow_a_gpu(self):
        (self.pid / 'ns/mnt').unlink()
        (self.pid / 'ns/mnt').symlink_to('mnt:[other]')
        self.assertIsNone(self.gate.read('nvidia'))
        (self.pid / 'ns/mnt').unlink()
        (self.pid / 'ns/mnt').symlink_to('mnt:[1]')
        original = self.command
        def replace_pid(args, **kwargs):
            result = original(args, **kwargs)
            if args[0] == str(self.binary):
                (self.pid / 'stat').write_text('123 (ollama) S ' + '1 ' * 22)
            return result
        self.run.side_effect = replace_pid
        self.assertIsNone(self.gate.read('nvidia'))


if __name__ == '__main__':
    unittest.main()
