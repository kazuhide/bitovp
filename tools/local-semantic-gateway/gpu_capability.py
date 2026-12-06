"""Pinned, model-free GPU enumeration in the dedicated runtime's OS context."""
from __future__ import annotations

from contextlib import nullcontext
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import time

from runtime_catalog import (DEV_GATEWAY_UNIT, DEV_LEGACY_UNIT, GPU_SELECTORS, LIFECYCLE_FIELDS, RUNTIME_SELECTORS,
                             effective_unit_argv, fingerprint, owned_app_cgroup, parse_environment,
                             verify_runtime_environment, verify_runtime_lifecycle, verify_vulkan_driver)

RUNTIME_SHA256 = '4a525117528467da41be4188ef8efbc3dbbca9da420fb25cd61cf49d104732fd'
BACKEND_PINS = {
    'nvidia': ('cuda_v13', 'libggml-cuda.so', '64fc38049d7b3d392db02859562c4f5d6f8cb534f5b82df7b2a91d5fd0d5060d'),
    'amd': ('rocm_v7_2', 'libggml-hip.so', 'e391c6eb97e70cd55c14984ff2fa2b4a843b89290ca0d539f9d2ee61e06beefc'),
}
PORTS = {'nvidia': 11435, 'amd': 11436}
DEV_RUNTIME_TARGETS = {'amd': (11441, DEV_LEGACY_UNIT)}
STATIC_UNIT_FIELDS = 'FragmentPath,DropInPaths,NeedDaemonReload,LoadState,Type,KillMode,ExecStart,Environment'
RECOVERABLE_UNIT_FIELDS = 'ControlGroup,' + STATIC_UNIT_FIELDS + ',' + ','.join(LIFECYCLE_FIELDS)


class RuntimeGpuCapability:
    def __init__(self, base=None, *, proc=Path('/proc'), sysfs=Path('/sys'), devices=Path('/dev'),
                 run=subprocess.run, now=time.time, targets=None, catalog=None):
        self.base = base or Path.home() / '.local/share/bitovp-llm-lab'
        self.proc, self.run, self.now = proc, run, now
        self.sysfs, self.devices = sysfs, devices
        self.verified_files = {}
        self.catalog = catalog
        self.targets = (targets if targets is not None else
                        {profile: (port, f'bitovp-llm-{profile}.service') for profile, port in PORTS.items()})

    def pinned(self, file, expected):
        stat = file.stat()
        identity = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
        if self.verified_files.get(str(file)) == (identity, expected):
            return True
        digest = hashlib.sha256()
        with file.open('rb') as handle:
            while chunk := handle.read(1024 * 1024):
                digest.update(chunk)
        if digest.hexdigest() != expected:
            return False
        self.verified_files[str(file)] = (identity, expected)
        return True

    def unit_properties(self, unit_name, fields):
        unit = self.run(['/usr/bin/systemctl', '--user', 'show', unit_name, '--property=' + fields, '--no-pager'],
                        check=True, capture_output=True, text=True, timeout=1).stdout
        if len(unit) > 4096:
            raise ValueError('invalid runtime unit metadata')
        return dict(line.split('=', 1) for line in unit.splitlines() if line)

    def empty_unit_array(self, unit_name, name, signature):
        unit_object = unit_name.replace('-', '_2d').replace('.', '_2e')
        response = self.run(['/usr/bin/busctl', '--user', 'get-property', 'org.freedesktop.systemd1',
                             f'/org/freedesktop/systemd1/unit/{unit_object}',
                             'org.freedesktop.systemd1.Service', name], check=True,
                            capture_output=True, text=True, timeout=1).stdout
        return response.strip() == signature + ' 0'

    def verify_recoverable_unit(self, unit_name, binary, properties, binding):
        path = Path.home() / '.config/systemd/user' / unit_name
        argv = [str(binary), 'serve']
        uid = os.getuid()
        if (properties.get('ControlGroup') != owned_app_cgroup(unit_name, uid)
                or path.is_symlink() or not path.is_file() or path.stat().st_uid != uid
                or effective_unit_argv(properties, path) != argv
                or [shlex.split(line[len('ExecStart='):]) for line in path.read_text().splitlines()
                    if line.startswith('ExecStart=')] != [argv]
                or not self.empty_unit_array(unit_name, 'EnvironmentFiles', 'a(sb)')):
            raise ValueError('runtime unit must be statically recoverable')
        verify_runtime_environment(parse_environment(shlex.split(properties.get('Environment', ''))), binding)
        verify_runtime_lifecycle(unit_name, properties)
        self.verify_linked_gateway(unit_name, properties)

    def verify_linked_gateway(self, unit_name, properties):
        if unit_name == DEV_LEGACY_UNIT and DEV_GATEWAY_UNIT in properties.get('BindsTo', '').split():
            gateway = self.unit_properties(DEV_GATEWAY_UNIT, 'StopWhenUnneeded')
            if gateway.get('StopWhenUnneeded') != 'no':
                raise ValueError('legacy runtime recovery requires a Gateway that stays running')

    def process(self, profile, binary):
        port, unit_name = self.targets[profile]
        fields = 'MainPID,DevicePolicy'
        if self.catalog:
            fields += ',' + RECOVERABLE_UNIT_FIELDS
        properties = self.unit_properties(unit_name, fields)
        if properties.get('DevicePolicy') != 'auto':
            raise ValueError('unverified runtime device restrictions')
        if self.catalog:
            self.verify_recoverable_unit(unit_name, binary, properties, self.catalog.binding())
        # systemctl show omits an empty DeviceAllow on supported systemd builds.
        # Require the typed D-Bus empty array; absence is never treated as empty.
        if not self.empty_unit_array(unit_name, 'DeviceAllow', 'a(ss)'):
            raise ValueError('unverified runtime device restrictions')
        pid = properties.get('MainPID', '')
        if not re.fullmatch(r'[1-9][0-9]{0,9}', pid):
            raise ValueError('inactive runtime')
        folder = self.proc / pid
        if (folder.stat().st_uid != os.getuid() or (folder / 'exe').resolve(strict=True) != binary.resolve(strict=True)
                or (folder / 'cmdline').read_bytes().split(b'\0') != [str(binary).encode(), b'serve', b'']):
            raise ValueError('runtime identity mismatch')
        for name in (('mnt', 'user', 'net') if self.catalog else ('mnt', 'user')):
            if os.readlink(folder / 'ns' / name) != os.readlink(self.proc / 'self/ns' / name):
                raise ValueError('runtime context mismatch')
        def status(path):
            return dict(line.split(':', 1) for line in path.read_text().splitlines() if ':' in line)
        own, runtime = status(self.proc / 'self/status'), status(folder / 'status')
        if (runtime.get('Seccomp', '').strip() != '0'
                or any(runtime.get(key, '').split() != own.get(key, '').split() for key in ('Uid', 'Gid', 'Groups', 'CapEff'))
                or any(key not in runtime or key not in own for key in ('Uid', 'Gid', 'Groups', 'CapEff'))
                or (folder / 'attr/current').read_text() != (self.proc / 'self/attr/current').read_text()):
            raise ValueError('runtime access context mismatch')
        # The exact service must own the fixed loopback listener; a different
        # process returning the same version/model must not borrow its GPU proof.
        address = f'0100007F:{port:04X}'
        inodes = {parts[9] for row in (self.proc / 'net/tcp').read_text().splitlines()[1:]
                  if len(parts := row.split()) >= 10 and parts[1] == address and parts[3] == '0A'}
        if not any(os.readlink(fd) in {f'socket:[{inode}]' for inode in inodes} for fd in (folder / 'fd').iterdir()):
            raise ValueError('runtime listener mismatch')
        env = parse_environment(item.decode() for item in (folder / 'environ').read_bytes().split(b'\0') if item)
        if self.catalog:
            verify_runtime_environment(env, self.catalog.binding())
            return folder, (folder / 'stat').read_text().rsplit(')', 1)[1].split()[19], env
        expected = {'OLLAMA_HOST': f'127.0.0.1:{port}', 'OLLAMA_NO_CLOUD': '1',
                    'OLLAMA_VULKAN': '0', 'GGML_VK_VISIBLE_DEVICES': '-1',
                    'OLLAMA_IGPU_ENABLE': '1' if profile == 'amd' else '0'}
        if profile == 'nvidia':
            expected.update(ROCR_VISIBLE_DEVICES='-1', HIP_VISIBLE_DEVICES='-1')
            if not re.fullmatch(r'GPU-[a-fA-F0-9-]{36}', env.get('CUDA_VISIBLE_DEVICES', '')):
                raise ValueError('GPU selector mismatch')
        else:
            expected['CUDA_VISIBLE_DEVICES'] = '-1'
            if (not re.fullmatch(r'[0-9]{1,2}', env.get('ROCR_VISIBLE_DEVICES', ''))
                    or env.get('HIP_VISIBLE_DEVICES') != env['ROCR_VISIBLE_DEVICES']):
                raise ValueError('GPU selector mismatch')
        if (any(env.get(key) != value for key, value in expected.items())
                or env.get('OLLAMA_LLM_LIBRARY', '') not in ('', BACKEND_PINS[profile][0])
                or any(env.get(key) for key in ('LD_PRELOAD', 'LD_AUDIT', 'HSA_OVERRIDE_GFX_VERSION', 'GPU_DEVICE_ORDINAL'))):
            raise ValueError('runtime environment mismatch')
        return folder, (folder / 'stat').read_text().rsplit(')', 1)[1].split()[19], env

    def catalog_identity(self):
        catalog = self.catalog
        self.verify_bound_artifacts(catalog.binding())
        return self.process(catalog.profile, catalog.binary)

    def verify_bound_artifacts(self, binding):
        binary = Path(binding['binaryPath'])
        artifacts = [{'path': str(binary), 'sha256': binding['binarySha256']}, *binding['libraries']]
        for item in artifacts:
            path, digest = Path(item['path']), item['sha256']
            info = path.lstat()
            if (not stat.S_ISREG(info.st_mode) or info.st_uid not in (0, os.getuid())
                    or info.st_mode & 0o022 or path.resolve(strict=True) != path or not self.pinned(path, digest)):
                raise ValueError('runtime artifact does not match the binding')
        for path in binding['libraryDirectories']:
            directory = Path(path)
            if not directory.is_dir() or directory.resolve(strict=True) != directory:
                raise ValueError('runtime library directory does not match the binding')
        if not os.access(binary, os.X_OK):
            raise ValueError('runtime binary is not executable')
        verify_vulkan_driver(binding)

    def legacy_artifacts(self, profile):
        prefix = self.base / 'runtime/0.40.14'
        binary, library_root = prefix / 'bin/ollama', prefix / 'lib/ollama'
        backend, library, expected = BACKEND_PINS[profile]
        directories = library_root, library_root / backend
        if not self.pinned(binary, RUNTIME_SHA256) or not self.pinned(directories[-1] / library, expected):
            raise ValueError('legacy runtime artifacts do not match')
        return binary, directories

    def legacy_identity(self, profile, *, observed=None):
        binary, directories = self.legacy_artifacts(profile)
        identity = self.process(profile, binary)
        if observed is not None and identity != observed:
            raise ValueError('legacy runtime listener changed')
        port, unit = self.targets[profile]
        environment = identity[2]
        binding = {'unit': unit, 'port': port, 'binaryPath': str(binary), 'binarySha256': RUNTIME_SHA256,
                   'selectors': {key: environment[key] for key in RUNTIME_SELECTORS if key in environment},
                   'libraryDirectories': [str(path) for path in directories]}
        verify_runtime_environment(environment, binding)
        properties = self.unit_properties(unit, 'MainPID,' + RECOVERABLE_UNIT_FIELDS)
        if properties.get('MainPID') != identity[0].name:
            raise ValueError('legacy runtime listener changed')
        self.verify_recoverable_unit(unit, binary, properties, binding)
        _, library, digest = BACKEND_PINS[profile]
        retained = {**binding, 'libraries': [{'path': str(directories[-1] / library), 'sha256': digest}],
                    'identity': fingerprint({**binding, 'profile': profile, 'backendArtifact': BACKEND_PINS[profile]})}
        self.verify_bound_artifacts(retained)
        return identity, retained

    def vulkan_device(self, row, profile):
        device_id = row.get('device_id')
        if not isinstance(device_id, str) or not re.fullmatch(r'[a-fA-F0-9]{4}:[a-fA-F0-9]{2}:[a-fA-F0-9]{2}\.[0-7]', device_id):
            return False
        pci = self.sysfs / 'bus/pci/devices' / device_id.lower()
        expected_vendor = '0x1002' if profile == 'amd' else '0x10de'
        if (pci / 'vendor').read_text().strip().lower() != expected_vendor:
            return False
        return any(self.device_access(self.devices / 'dri' / render.name,
                                      device_number=self.registered_device(render / 'dev'))
                   for render in (pci / 'drm').glob('renderD*') if re.fullmatch(r'renderD[0-9]{1,4}', render.name))

    @staticmethod
    def device_access(path, *, device_number):
        info = path.stat()
        return (stat.S_ISCHR(info.st_mode) and info.st_rdev == device_number
                and os.access(path, os.R_OK | os.W_OK))

    @staticmethod
    def registered_device(path, *, expected_minor=None):
        value = path.read_text().strip()
        if not re.fullmatch(r'[0-9]{1,7}:[0-9]{1,7}', value):
            raise ValueError('unknown kernel device number')
        major, minor = map(int, value.split(':'))
        if (not 0 < major <= 4095 or not 0 <= minor <= 1048575
                or (expected_minor is not None and minor != expected_minor)):
            raise ValueError('unknown kernel device number')
        return os.makedev(major, minor)

    def passive_devices(self, profile, env):
        """Read kernel metadata and permissions, without opening a GPU device."""
        if profile == 'nvidia':
            character_devices = (self.proc / 'devices').read_text().partition('Character devices:\n')[2].partition('\nBlock devices:')[0]
            majors = [int(match[1]) for line in character_devices.splitlines()
                      if (match := re.fullmatch(r'\s*([0-9]{1,4})\s+nvidia(?:-frontend)?\s*', line))]
            if len(majors) != 1 or not 0 < majors[0] <= 4095:
                return False
            matches = []
            for folder in (self.proc / 'driver/nvidia/gpus').iterdir():
                data = (folder / 'information').read_text()
                if len(data) > 16_384:
                    return False
                fields = dict((key.strip(), value.strip()) for line in data.splitlines()
                              if ':' in line for key, value in [line.split(':', 1)])
                if fields.get('GPU UUID') == env['CUDA_VISIBLE_DEVICES']:
                    value = fields.get('Device Minor', '')
                    if not re.fullmatch(r'[0-9]{1,3}', value) or int(value) >= 255:
                        return False
                    matches.append(int(value))
            return (len(matches) == 1
                    and self.device_access(self.devices / f'nvidia{matches[0]}', device_number=os.makedev(majors[0], matches[0]))
                    and self.device_access(self.devices / 'nvidiactl', device_number=os.makedev(majors[0], 255)))
        nodes = []
        for node in (self.sysfs / 'class/kfd/kfd/topology/nodes').iterdir():
            gpu_id = int((node / 'gpu_id').read_text().strip())
            if gpu_id == 0:
                continue
            properties = dict(line.split(None, 1) for line in (node / 'properties').read_text().splitlines())
            minor = int(properties['drm_render_minor'])
            if gpu_id < 0 or not 128 <= minor <= 4095:
                return False
            nodes.append((gpu_id, minor))
        if (not 1 <= len(nodes) <= 16 or len(set(nodes)) != len(nodes)
                or len({minor for _, minor in nodes}) != len(nodes)
                or int(env['ROCR_VISIBLE_DEVICES']) >= len(nodes)
                or not self.device_access(self.devices / 'kfd', device_number=self.registered_device(self.sysfs / 'class/kfd/kfd/dev'))):
            return False
        # KFD ordering need not equal ROCr ordering. Require access to every
        # candidate, and leave actual selected-backend enumeration to job use.
        for _, minor in nodes:
            device = self.sysfs / f'class/drm/renderD{minor}/device'
            registered = self.registered_device(device.parent / 'dev', expected_minor=minor)
            if ((device / 'vendor').read_text().strip().lower() != '0x1002'
                    or (device / 'driver').resolve(strict=True).name != 'amdgpu'
                    or not self.device_access(self.devices / f'dri/renderD{minor}', device_number=registered)):
                return False
        return True

    def inspect(self, profile):
        """Metadata readiness only; does not prove free VRAM or initialize a backend."""
        try:
            if profile not in BACKEND_PINS:
                return None
            prefix = self.base / 'runtime/0.40.14'
            binary, libraries = prefix / 'bin/ollama', prefix / 'lib/ollama'
            backend, library, expected = BACKEND_PINS[profile]
            if not self.pinned(binary, RUNTIME_SHA256) or not self.pinned(libraries / backend / library, expected):
                return None
            folder, identity, env = self.process(profile, binary)
            if not self.passive_devices(profile, env) or self.process(profile, binary)[:2] != (folder, identity):
                return None
            return {'version': 'bitovp-runtime-gpu-capability-v1', 'profile': profile,
                    'method': 'PASSIVE_DEVICE_ACCESS', 'backend': 'CUDA' if profile == 'nvidia' else 'ROCm',
                    'observedAt': round(self.now() * 1000)}
        except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
            return None

    def read(self, profile):
        """No model file, server start, chat, generate, download, unload or shell."""
        result = self._discover(profile)
        return result[0] if result else None

    def inventory(self, profile, validate_model, *, discovery_lock=None, include_binding=False):
        with discovery_lock if discovery_lock is not None else nullcontext():
            result = self._discover(profile)
        if not result:
            return None
        proof, usable, binary, identity = result
        model = validate_model()
        # Bind metadata to the listener and selectors observed around the scan.
        # The model metadata calls must not hold the shared GPU memory lock.
        try:
            if self.process(profile, binary) != identity:
                return None
            if include_binding:
                _, binding = self.legacy_identity(profile, observed=identity)
        except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
            return None
        devices = {}
        for row in usable:
            device_id, name = row['name'], row.get('description')
            device = devices.setdefault(device_id, {'id': device_id})
            if isinstance(name, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9 ._()+™®-]{0,95}', name):
                device['name'] = name
        observation = list(devices.values()), proof, model
        return (*observation, binding) if include_binding else observation

    def _discover(self, profile):
        try:
            if profile not in BACKEND_PINS or (self.catalog and self.catalog.profile != profile):
                return None
            if self.catalog:
                binary = self.catalog.binary
                libraries = self.catalog.library_directories
                expected_library = self.catalog.backend
                folder, identity, env = self.catalog_identity()
            else:
                binary, libraries = self.legacy_artifacts(profile)
                expected_library = 'CUDA' if profile == 'nvidia' else 'ROCm'
                folder, identity, env = self.process(profile, binary)
            # Use the active service's selectors and only the fixed backend's
            # libraries. No request or ambient Gateway environment selects code.
            probe_env = dict(self.catalog.selectors) if self.catalog else {
                key: value for key, value in env.items() if key in GPU_SELECTORS}
            probe_env.update(PATH='/usr/bin:/bin', HOME=str(Path.home()), OLLAMA_NO_CLOUD='1',
                             LD_LIBRARY_PATH=':'.join(str(path) for path in libraries))
            argv = [str(binary), 'gpu-discover']
            for path in libraries:
                argv.extend(('--lib-dir', str(path)))
            result = self.run(argv, env=probe_env, check=True,
                              capture_output=True, text=True, timeout=3)
            if len(result.stdout) > 16_384 or len(result.stderr) > 131_072:
                return None
            devices = json.loads(result.stdout)['devices']
            if not isinstance(devices, list) or not 1 <= len(devices) <= 16:
                return None
            usable = [row for row in devices if isinstance(row, dict)
                      and row.get('library') == expected_library and row.get('index_matches_backend') is True
                      and isinstance(row.get('name'), str) and re.fullmatch(expected_library + r'[0-9]{1,2}', row['name'])
                      and type(row.get('total_memory')) is int and type(row.get('free_memory')) is int
                      and 0 < row['free_memory'] <= row['total_memory']
                      and (expected_library != 'Vulkan' or self.vulkan_device(row, profile))]
            if not usable:
                return None
            observed_at = round(self.now() * 1000)
            if (self.catalog_identity() if self.catalog else self.process(profile, binary))[:2] != (folder, identity):
                return None
            return ({'version': 'bitovp-runtime-gpu-capability-v1', 'profile': profile,
                     'method': 'OLLAMA_NATIVE_DISCOVERY', 'backend': expected_library,
                     'observedAt': observed_at}, usable, binary, (folder, identity, env))
        except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
            return None
