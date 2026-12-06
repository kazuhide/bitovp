"""Operator-owned Ollama targets and public model selections."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import stat

SHA = re.compile(r'[a-f0-9]{64}')
RUNTIME_ID = re.compile(r'[a-z][a-z0-9-]{0,31}')
VERSION = re.compile(r'[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}')
MODEL = re.compile(r'[A-Za-z0-9][A-Za-z0-9._/-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?')
UNIT = re.compile(r'bitovp-(?:dev-)?llm-[a-z0-9][a-z0-9-]{0,63}\.service')
SAFE_PATH = re.compile(r'/[A-Za-z0-9._/-]{1,1023}')
BACKENDS = {'amd': {'ROCm', 'Vulkan'}, 'nvidia': {'CUDA'}}
LIBRARIES = {'ROCm': 'libggml-hip.so', 'CUDA': 'libggml-cuda.so', 'Vulkan': 'libggml-vulkan.so'}
GPU_SELECTORS = frozenset(('CUDA_VISIBLE_DEVICES', 'ROCR_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES',
                          'OLLAMA_VULKAN', 'GGML_VK_VISIBLE_DEVICES', 'OLLAMA_IGPU_ENABLE'))
OPTIONAL_SELECTORS = frozenset(('OLLAMA_LLM_LIBRARY', 'VK_DRIVER_FILES', 'VK_ICD_FILENAMES', 'LD_LIBRARY_PATH'))
RUNTIME_SELECTORS = GPU_SELECTORS | OPTIONAL_SELECTORS
FORBIDDEN_OVERRIDES = (
    'LD_PRELOAD', 'LD_AUDIT', 'HSA_OVERRIDE_GFX_VERSION', 'GPU_DEVICE_ORDINAL',
    'AMD_VISIBLE_DEVICES', 'DRI_PRIME', 'VK_LAYER_PATH', 'VK_ADD_LAYER_PATH', 'VK_INSTANCE_LAYERS',
    'VK_ADD_DRIVER_FILES', 'VK_LOADER_DRIVERS_SELECT', 'VK_LOADER_DRIVERS_DISABLE',
    'MESA_VK_DEVICE_SELECT', 'MESA_VK_DEVICE_SELECT_FORCE_DEFAULT_DEVICE',
)
RADEON_DRIVER = re.compile(r'libvulkan_radeon\.so(?:\.[0-9.]+)?')
DEV_LEGACY_UNIT = 'bitovp-dev-llm-amd.service'
DEV_GATEWAY_UNIT = 'bitovp-dev-semantic-gateway.service'
RESERVED_UNITS = {'bitovp-llm-amd.service', 'bitovp-llm-nvidia.service', DEV_LEGACY_UNIT}
LIFECYCLE_EDGES = (
    'Requires', 'RequiredBy', 'Requisite', 'RequisiteOf', 'Wants', 'WantedBy', 'BindsTo', 'BoundBy',
    'PartOf', 'ConsistsOf', 'Upholds', 'UpheldBy', 'Conflicts', 'ConflictedBy', 'Triggers', 'TriggeredBy',
    'PropagatesStopTo', 'StopPropagatedFrom', 'OnFailure', 'OnFailureOf', 'OnSuccess', 'OnSuccessOf',
)
ORDINARY_RUNTIME_EDGES = {'Requires': ('basic.target', 'app.slice'), 'WantedBy': ('default.target',),
                          'Conflicts': ('shutdown.target',)}
LIFECYCLE_HOOKS = ('ExecCondition', 'ExecStartPre', 'ExecStartPost', 'ExecStop', 'ExecStopPost', 'ExecReload',
                   'RestartForceExitStatus')
LIFECYCLE_ACTIONS = ('FailureAction', 'SuccessAction', 'StartLimitAction', 'JobTimeoutAction')
LIFECYCLE_FIELDS = ('Restart', *LIFECYCLE_EDGES, *LIFECYCLE_HOOKS, *LIFECYCLE_ACTIONS)


def matches(pattern, value):
    return isinstance(value, str) and bool(pattern.fullmatch(value))


def model_name(value):
    return (matches(MODEL, value) and len(value) <= 128
            and all(part not in ('', '.', '..') for part in value.split(':', 1)[0].split('/')))


def target_shape(value, profile):
    return (isinstance(value, dict)
            and set(value) == {'runtimeId', 'profile', 'backend', 'model', 'modelDigest', 'runtimeVersion',
                               'bindingDigest'}
            and value['profile'] == profile and profile in BACKENDS
            and isinstance(value['backend'], str) and value['backend'] in BACKENDS[profile]
            and matches(RUNTIME_ID, value['runtimeId']) and model_name(value['model'])
            and matches(SHA, value['modelDigest']) and matches(VERSION, value['runtimeVersion'])
            and matches(SHA, value['bindingDigest']))


def absolute_path(value):
    return matches(SAFE_PATH, value) and Path(value).as_posix() == value and '..' not in Path(value).parts


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'),
                                    allow_nan=False).encode()).hexdigest()


def artifact(value):
    return (isinstance(value, dict) and set(value) == {'path', 'sha256'}
            and absolute_path(value['path']) and matches(SHA, value['sha256']))


def parse_environment(items):
    environment = {}
    for item in items:
        key, separator, value = item.partition('=')
        if not separator or key in environment:
            raise ValueError('ambiguous runtime environment')
        environment[key] = value
    return environment


def verify_runtime_environment(environment, binding):
    if (environment.get('OLLAMA_HOST') != f"127.0.0.1:{binding['port']}"
            or environment.get('OLLAMA_NO_CLOUD') != '1'
            or any(environment.get(key) != binding['selectors'].get(key) for key in RUNTIME_SELECTORS)
            or environment.get('LD_LIBRARY_PATH', '') not in ('', ':'.join(binding['libraryDirectories']))
            or any(environment.get(key) for key in FORBIDDEN_OVERRIDES)):
        raise ValueError('runtime environment does not match the binding')


def verify_runtime_lifecycle(unit, properties):
    if (properties.get('Restart') != 'no' or any(properties.get(key) for key in LIFECYCLE_HOOKS)
            or any(properties.get(key, 'none') != 'none' for key in LIFECYCLE_ACTIONS)):
        raise ValueError('runtime service has automatic lifecycle actions')
    for key in LIFECYCLE_EDGES:
        allowed = ORDINARY_RUNTIME_EDGES.get(key, ())
        if unit == DEV_LEGACY_UNIT and key in ('BindsTo', 'WantedBy'):
            allowed += (DEV_GATEWAY_UNIT,)
        if set(properties.get(key, '').split()).difference(allowed):
            raise ValueError('runtime service lifecycle must be independent of its peers')


def owned_app_cgroup(unit, uid):
    return f'/user.slice/user-{uid}.slice/user@{uid}.service/app.slice/{unit}'


def effective_unit_argv(state, unit_path):
    if (state.get('LoadState') != 'loaded' or state.get('Type') != 'simple' or state.get('KillMode') != 'control-group'
            or state.get('NeedDaemonReload') != 'no' or state.get('DropInPaths') != ''
            or Path(state.get('FragmentPath', '')).resolve() != unit_path.resolve()):
        raise ValueError('unverified runtime unit')
    effective = state.get('ExecStart', '')
    match = re.match(r'^\{ path=([^;]+) ; argv\[\]=([^;]+) ;', effective)
    if match is None or effective.count('{') != 1:
        raise ValueError('unverified runtime command')
    argv = shlex.split(match[2])
    if not argv or not Path(argv[0]).is_absolute() or Path(match[1].strip()).resolve() != Path(argv[0]).resolve():
        raise ValueError('unverified runtime command')
    return argv


def binding_shape(value, digest):
    return (isinstance(value, dict)
            and set(value) == {'identity', 'unit', 'port', 'binaryPath', 'binarySha256', 'selectors', 'libraryDirectories', 'libraries'}
            and value['identity'] == digest and matches(SHA, value['binarySha256'])
            and matches(UNIT, value['unit']) and absolute_path(value['binaryPath'])
            and type(value['port']) is int and 1024 <= value['port'] <= 65535
            and isinstance(value['selectors'], dict) and GPU_SELECTORS <= value['selectors'].keys()
            and RUNTIME_SELECTORS >= value['selectors'].keys()
            and all(isinstance(selector, str) for selector in value['selectors'].values())
            and isinstance(value['libraries'], list) and 1 <= len(value['libraries']) <= 32
            and all(artifact(item) for item in value['libraries'])
            and len({item['path'] for item in value['libraries']}) == len(value['libraries'])
            and isinstance(value['libraryDirectories'], list) and 1 <= len(value['libraryDirectories']) <= 8
            and all(absolute_path(path) for path in value['libraryDirectories']))


def verify_vulkan_driver(binding):
    selectors = binding['selectors']
    icd = selectors.get('VK_DRIVER_FILES') or selectors.get('VK_ICD_FILENAMES')
    if not icd:
        return
    path = Path(icd)
    pins = {Path(item['path']): item['sha256'] for item in binding['libraries']}
    with path.open('rb') as file:
        data = file.read(65_537)
    if len(data) > 65_536 or hashlib.sha256(data).hexdigest() != pins.get(path):
        raise ValueError('Vulkan driver manifest does not match the binding')

    def unique_fields(fields):
        if len({key.casefold() for key, _ in fields}) != len(fields):
            raise ValueError('ambiguous Vulkan driver manifest')
        return dict(fields)

    config = json.loads(data, object_pairs_hook=unique_fields)
    library = config['ICD']['library_path']
    if not isinstance(library, str) or '/' not in library:
        raise ValueError('Vulkan driver manifest must name an explicit library path')
    driver = (path.parent / library).resolve(strict=True)
    if not RADEON_DRIVER.fullmatch(driver.name) or driver not in pins:
        raise ValueError('Vulkan driver manifest library is not pinned')


def valid_selectors(row):
    values = row['selectors']
    if (not isinstance(values, dict) or not GPU_SELECTORS <= values.keys()
            or not values.keys() <= GPU_SELECTORS | OPTIONAL_SELECTORS
            or any(not isinstance(value, str) for value in values.values())
            or values.get('LD_LIBRARY_PATH', '') not in ('', ':'.join(row['libraryDirectories']))
            or values['OLLAMA_IGPU_ENABLE'] not in ('0', '1')):
        return False
    backend = row['backend']
    cuda, hip, rocr = (values[key] for key in ('CUDA_VISIBLE_DEVICES', 'HIP_VISIBLE_DEVICES', 'ROCR_VISIBLE_DEVICES'))
    driver_keys = {'VK_DRIVER_FILES', 'VK_ICD_FILENAMES'} & values.keys()
    index = re.compile(r'[0-9]{1,2}')
    driver = values[next(iter(driver_keys))] if len(driver_keys) == 1 else None
    if backend == 'Vulkan':
        return (values['OLLAMA_VULKAN'] == '1' and matches(index, values['GGML_VK_VISIBLE_DEVICES'])
                and cuda == hip == rocr == '-1' and absolute_path(driver)
                and driver.endswith('.json') and
                any(item['path'] == driver for item in row['libraries'])
                and any(RADEON_DRIVER.fullmatch(Path(item['path']).name)
                        for item in row['libraries'])
                and values.get('OLLAMA_LLM_LIBRARY', '') in ('', 'vulkan'))
    if driver_keys or values['OLLAMA_VULKAN'] != '0' or values['GGML_VK_VISIBLE_DEVICES'] != '-1':
        return False
    if backend == 'ROCm':
        return (cuda == '-1' and hip == rocr and matches(index, hip)
                and re.fullmatch(r'(?:|rocm_v[0-9_]+)', values.get('OLLAMA_LLM_LIBRARY', '')) is not None)
    return (hip == rocr == '-1' and re.fullmatch(r'GPU-[a-fA-F0-9-]{36}', cuda) is not None
            and re.fullmatch(r'(?:|cuda_v[0-9_]+)', values.get('OLLAMA_LLM_LIBRARY', '')) is not None)


def public_models(installed, allowed, runtime_version, *, gpu_ready):
    if not isinstance(installed, list):
        return []
    named = {}
    for model in installed:
        if (isinstance(model, dict) and model_name(model.get('name')) and matches(SHA, model.get('digest'))):
            named.setdefault(model['name'], set()).add(model['digest'])
    rows = [{'name': name, 'digest': next(iter(digests)), 'runtimeVersion': runtime_version,
             'available': gpu_ready and allowed.get(name) in digests}
            for name, digests in named.items() if len(digests) == 1]
    return sorted(rows, key=lambda row: (not row['available'], row['name']))[:16]


class CatalogEntry:
    def __init__(self, row, *, dev):
        fields = {'runtimeId', 'profile', 'backend', 'unit', 'port', 'runtimeVersion',
                  'binary', 'libraries', 'libraryDirectories', 'selectors', 'allowedModels'}
        prefix = 'bitovp-dev-llm-' if dev else 'bitovp-llm-'
        if (not isinstance(row, dict) or set(row) != fields
                or not matches(RUNTIME_ID, row['runtimeId']) or row['runtimeId'].startswith('legacy-')
                or not isinstance(row['profile'], str) or row['profile'] not in BACKENDS
                or not isinstance(row['backend'], str) or row['backend'] not in BACKENDS[row['profile']]
                or not matches(UNIT, row['unit']) or not row['unit'].startswith(prefix) or row['unit'] in RESERVED_UNITS
                or type(row['port']) is not int or not 1024 <= row['port'] <= 65535 or 11434 <= row['port'] <= 11441
                or not matches(VERSION, row['runtimeVersion']) or not artifact(row['binary'])):
            raise ValueError('invalid local runtime identity')
        libraries, directories = row['libraries'], row['libraryDirectories']
        if (not isinstance(libraries, list) or not 1 <= len(libraries) <= 32
                or any(not artifact(item) for item in libraries)
                or len({item['path'] for item in libraries}) != len(libraries)
                or not isinstance(directories, list) or not 1 <= len(directories) <= 8
                or any(not absolute_path(path) for path in directories) or len(set(directories)) != len(directories)
                or not any(Path(item['path']).name == LIBRARIES[row['backend']] and
                           str(Path(item['path']).parent) in directories for item in libraries)
                or not valid_selectors(row)):
            raise ValueError('invalid local runtime library or selectors')
        allowed = row['allowedModels']
        if (not isinstance(allowed, list) or len(allowed) > 16
                or any(not isinstance(item, dict) or set(item) != {'name', 'digest'} or
                       not model_name(item['name']) or not matches(SHA, item['digest']) for item in allowed)
                or len({item['name'] for item in allowed}) != len(allowed)):
            raise ValueError('invalid local runtime model allowlist')
        self.runtime_id, self.profile, self.backend = row['runtimeId'], row['profile'], row['backend']
        self.unit, self.port, self.runtime_version = row['unit'], row['port'], row['runtimeVersion']
        self.binary = Path(row['binary']['path'])
        self.binary_hash = row['binary']['sha256']
        self.libraries = tuple((Path(item['path']), item['sha256']) for item in libraries)
        self.library_directories = tuple(Path(directory) for directory in directories)
        self.selectors = dict(row['selectors'])
        self.allowed_models = {item['name']: item['digest'] for item in allowed}
        self.identity = fingerprint({key: value for key, value in row.items() if key != 'allowedModels'})

    def binding(self):
        return {'identity': self.identity, 'unit': self.unit, 'port': self.port,
                'binaryPath': str(self.binary), 'binarySha256': self.binary_hash,
                'selectors': self.selectors, 'libraryDirectories': [str(path) for path in self.library_directories],
                'libraries': [{'path': str(path), 'sha256': digest} for path, digest in self.libraries]}

    def accepts(self, target):
        return (target['bindingDigest'] == self.identity
                and target['profile'] == self.profile and target['backend'] == self.backend
                and target['runtimeVersion'] == self.runtime_version and
                self.allowed_models.get(target['model']) == target['modelDigest'])

    def models(self, installed, *, gpu_ready):
        return public_models(installed, self.allowed_models, self.runtime_version, gpu_ready=gpu_ready)

class RuntimeCatalog:
    def __init__(self, value, *, dev):
        if (not isinstance(value, dict) or set(value) != {'version', 'runtimes'}
                or value['version'] != 'bitovp-ollama-runtime-catalog-v1' or not isinstance(value['runtimes'], list)
                or len(value['runtimes']) > (7 if dev else 6)):
            raise ValueError('invalid local runtime catalog')
        entries = [CatalogEntry(row, dev=dev) for row in value['runtimes']]
        self.entries = {entry.runtime_id: entry for entry in entries}
        if (len(self.entries) != len(entries) or len({entry.port for entry in entries}) != len(entries)
                or len({entry.unit for entry in entries}) != len(entries)):
            raise ValueError('local runtime identifiers, ports and units must be distinct')

    @classmethod
    def from_file(cls, path, *, dev):
        if not path.is_absolute() or path.resolve(strict=True) != path:
            raise ValueError('runtime catalog must be an owned private regular file')
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, 'rb') as file:
            info = os.fstat(file.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & 0o077 or info.st_size > 65_536):
                raise ValueError('runtime catalog must be an owned private regular file')
            data = file.read(65_537)
            if len(data) > 65_536:
                raise ValueError('local runtime catalog too large')
            return cls(json.loads(data), dev=dev)
