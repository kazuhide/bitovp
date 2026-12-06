#!/usr/bin/env python3
"""Offline operator release attestation. It never rewrites the failed job."""
from __future__ import annotations
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shlex
import signal
import sqlite3
import subprocess
import time
import uuid

from gateway import (DEV_RUNTIME_TARGETS, GatewayError, PORTS, Store, UNCONFIRMED_ERRORS, canonical_hash,
                     gateway_location, inference_lease, release_unit_names, runtime_release_bindings,
                     validate_runtime_release)
from gpu_capability import RuntimeGpuCapability
from runtime_catalog import (LIFECYCLE_FIELDS, effective_unit_argv, owned_app_cgroup, parse_environment,
                             verify_runtime_environment, verify_runtime_lifecycle)


def pid_start_ticks(pid):
    try:
        text = Path(f'/proc/{pid}/stat').read_text()
        return int(text[text.rindex(')') + 2:].split()[19])
    except FileNotFoundError:
        return None


def cgroup_pids(group):
    root = Path('/sys/fs/cgroup') / group.lstrip('/')
    found = set()
    if root.exists():
        for path in root.rglob('cgroup.procs'):
            found.update(int(p) for p in path.read_text().split())
    return sorted(found)


def listener_present(port):
    for source in (Path('/proc/net/tcp'), Path('/proc/net/tcp6')):
        for row in source.read_text().splitlines()[1:]:
            fields = row.split()
            if fields[3] == '0A' and fields[1].endswith(f':{port:04X}'):
                return True
    return False


def effective_unit_configuration(lab, directory, unit_path, unit_text, state, *, dev=False, binding=None):
    lines = [line.split('=', 1)[1] for line in unit_text.splitlines() if line.startswith('ExecStart=')]
    if len(lines) != 1:
        raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
    try:
        argv = effective_unit_argv(state, unit_path)
        if shlex.split(lines[0]) != argv:
            raise ValueError('different runtime command')
    except ValueError as error:
        raise GatewayError('OPERATOR_OWNER_MISMATCH', 422) from error
    executable = Path(argv[0]).resolve()
    gateway_unit, backend_unit = (None, binding['unit']) if binding is not None else release_unit_names('amd', dev=dev)
    retained = {}
    if unit_path.name == gateway_unit:
        script = str(directory / 'gateway.py')
        expected = ['-B', script, '--dev', '--directory', str(directory)] if dev else [script, '--directory', str(directory)]
        suffix = argv[len(expected) + 1:]
        if executable != Path('/usr/bin/python3').resolve() or argv[1:len(expected) + 1] != expected:
            raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
        if suffix:
            if len(suffix) != 2 or suffix[0] != '--runtime-catalog':
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            catalog = Path(suffix[1])
            if not catalog.is_absolute() or catalog.resolve() != catalog or not catalog.is_relative_to(directory):
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
    elif binding is not None or dev:
        expected_binary = binding['binaryPath'] if binding is not None else str(lab / 'runtime/0.40.14/bin/ollama')
        expected_port = binding['port'] if binding is not None else DEV_RUNTIME_TARGETS['amd'][0]
        try:
            environment = parse_environment(shlex.split(state.get('Environment', '')))
            if binding is not None:
                verify_runtime_environment(environment, binding)
                verify_runtime_lifecycle(unit_path.name, state)
        except ValueError as error:
            raise GatewayError('OPERATOR_OWNER_MISMATCH', 422) from error
        if (unit_path.name != backend_unit or argv != [expected_binary, 'serve']
                or environment.get('OLLAMA_HOST') != f'127.0.0.1:{expected_port}' or state.get('EnvironmentFiles') != ''):
            raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
        if binding is not None:
            retained = {'binarySha256': binding['binarySha256'], 'runtimeBinding': binding}
    elif not executable.is_relative_to((lab / 'runtime').resolve()) or executable.name != 'ollama' or argv[1:] != ['serve']:
        raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
    return {'executable': str(executable), 'argv': argv, 'fragmentPath': str(unit_path.resolve()),
            'dropInPaths': [], 'needDaemonReload': False, 'killMode': 'control-group', 'type': 'simple',
            **retained}


def main_process_identity(pid, configuration, proc_root=Path('/proc')):
    try:
        executable = proc_root / str(pid) / 'exe'
        raw = (proc_root / str(pid) / 'cmdline').read_bytes()
        argv = raw.rstrip(b'\0').decode('utf-8').split('\0')
        expected = configuration['argv']
        if (str(executable.resolve(strict=True)) != configuration['executable'] or len(argv) != len(expected)
                or Path(argv[0]).resolve() != Path(expected[0]).resolve() or argv[1:] != expected[1:]):
            raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
        digest = hashlib.sha256()
        with executable.open('rb') as handle:
            while chunk := handle.read(1024 * 1024): digest.update(chunk)
        if 'binarySha256' in configuration and digest.hexdigest() != configuration['binarySha256']:
            raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
        if 'runtimeBinding' in configuration:
            folder = proc_root / str(pid)
            if os.readlink(folder / 'ns/mnt') != os.readlink(proc_root / 'self/ns/mnt'):
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            values = (folder / 'environ').read_bytes().split(b'\0')
            verify_runtime_environment(parse_environment(item.decode() for item in values if item),
                                       configuration['runtimeBinding'])
        return {'mainProcessExeHash': digest.hexdigest(), 'mainProcessArgvHash': hashlib.sha256(raw).hexdigest()}
    except (OSError, ValueError, IndexError):
        raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)


def validate_stopped_units(capture, read_unit, read_group, read_pid, unit_hash, *, dev=False):
    """The flags are derived from fresh OS reads, never accepted from a proof-file caller."""
    result = []
    for before in capture['units']:
        state = read_unit(before['unitName'])
        stopped_states = ('inactive', 'failed') if dev else ('inactive',)
        if (state.get('ActiveState') not in stopped_states or state.get('MainPID') != '0'
                or state.get('effectiveConfigHash') != before['effectiveConfigHash']
                or read_group(before['cgroup']) or unit_hash(before['unitName']) != before['unitFileHash']
                or any(read_pid(p['pid']) == p['startTicks'] for p in before['oldProcesses'])):
            raise GatewayError('OPERATOR_STOP_UNCONFIRMED', 422)
        result.append({**before, 'observedStoppedAt': time.time(), 'activeState': state['ActiveState'],
                       'mainPid': 0, 'cgroupEmpty': True, 'oldPidsGone': True})
    return result


class OfflineOperator:
    dev = False
    binding = None
    bound_ports = None

    def __init__(self, directory, *, dev=False):
        self.directory = Path(directory).resolve()
        self.lab = Path.home() / '.local/share/bitovp-llm-lab'
        self.dev = dev
        self.artifacts = RuntimeGpuCapability()
        if self.dev:
            (_, gateway_port), self.inference_lock = gateway_location(self.directory, dev=True)
            gateway_unit, backend_unit = release_unit_names('amd', dev=True)
            self.dev_ports = {gateway_unit: gateway_port, backend_unit: DEV_RUNTIME_TARGETS['amd'][0]}
            return
        self.inference_lock = self.lab / 'locks/inference.lock'
        if (self.directory != self.lab / 'gateway'
                or json.loads((self.lab / 'lab-identity.json').read_text()).get('owner') != 'bitovp-dual-gpu-llm-20261104'
                or json.loads((self.directory / 'owner.json').read_text()).get('owner') != 'bitovp-local-story-integration-20261104'):
            raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)

    def row_and_quarantine(self, job):
        uri = (self.directory / 'state/jobs.sqlite3').as_uri() + '?mode=ro'
        with closing(sqlite3.connect(uri, uri=True)) as db:
            db.row_factory = sqlite3.Row
            found = db.execute('SELECT * FROM jobs WHERE id=?', (job,)).fetchone()
            if found is None:
                raise GatewayError('INVALID_RELEASE_PROOF', 422)
            row = dict(found)
            binding = Store.release_binding(db, row)
            bindings = runtime_release_bindings(row, binding=binding)
            quarantine = db.execute('SELECT * FROM runtime_quarantines WHERE profile=?', (bindings['profile'],)).fetchone()
            if (row['state'] != 'FAILED' or row['cleanup_confirmed'] != 0 or row['error_code'] not in UNCONFIRMED_ERRORS
                    or quarantine is None or db.execute("SELECT 1 FROM jobs WHERE state NOT IN ('SUCCEEDED','FAILED','CANCELLED') LIMIT 1").fetchone()):
                raise GatewayError('INVALID_RELEASE_PROOF', 422)
            self.binding = binding
            self.bound_ports = None
            if binding is not None:
                backend, = release_unit_names(bindings['profile'], dev=self.dev, binding=binding)
                self.bound_ports = {backend: binding['port']}
            return row, dict(quarantine)

    def unit_hash(self, unit):
        path = Path.home() / '.config/systemd/user' / unit
        if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid():
            raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
        text = path.read_text()
        if self.binding is not None:
            if unit != self.binding['unit']:
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            expected_root = self.binding['binaryPath']
        else:
            gateway, _ = release_unit_names('amd', dev=self.dev)
            expected_root = self.directory if unit == gateway and self.dev else self.lab
        if str(expected_root) not in text:
            raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
        return hashlib.sha256(path.read_bytes()).hexdigest()

    def unit_state(self, unit):
        allowed = (self.bound_ports if self.bound_ports is not None else
                   self.dev_ports if self.dev else {unit for profile in PORTS for unit in release_unit_names(profile)})
        if unit not in allowed:
            raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
        fields = ['-p', 'MainPID', '-p', 'ActiveState', '-p', 'ControlGroup', '-p', 'KillMode', '-p', 'ExecStart',
                  '-p', 'FragmentPath', '-p', 'DropInPaths', '-p', 'NeedDaemonReload', '-p', 'LoadState', '-p', 'Type']
        if self.binding is not None:
            fields.extend('--property=' + key for key in LIFECYCLE_FIELDS)
        managed_backend = (self.binding is not None and unit == self.binding['unit']) or (
            self.dev and self.binding is None and unit == release_unit_names('amd', dev=True)[1])
        if managed_backend:
            fields.extend(['-p', 'Environment'])
        response = subprocess.run(['systemctl', '--user', 'show', unit, *fields], capture_output=True,
                                  text=True, timeout=10, check=True)
        state = dict(line.split('=', 1) for line in response.stdout.splitlines() if '=' in line)
        if managed_backend:
            # systemctl omits an empty array, even with --all.
            unit_object = unit.replace('-', '_2d').replace('.', '_2e')
            files = subprocess.run(
                ['/usr/bin/busctl', '--user', 'get-property', 'org.freedesktop.systemd1',
                 f'/org/freedesktop/systemd1/unit/{unit_object}',
                 'org.freedesktop.systemd1.Service', 'EnvironmentFiles'],
                capture_output=True, text=True, timeout=10, check=True)
            if files.stdout.strip() != 'a(sb) 0':
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            state['EnvironmentFiles'] = ''
        return state

    def checked_unit_state(self, unit):
        state = self.unit_state(unit)
        path = Path.home() / '.config/systemd/user' / unit
        self.unit_hash(unit)
        if self.binding is not None:
            try:
                self.artifacts.verify_linked_gateway(unit, state)
                self.artifacts.verify_bound_artifacts(self.binding)
            except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422) from error
        configuration = effective_unit_configuration(self.lab, self.directory, path, path.read_text(), state,
                                                     dev=self.dev, binding=self.binding)
        return {**state, 'effectiveConfigHash': canonical_hash(configuration)}, configuration

    def check_dev_listener_stopped(self, unit, state, group):
        ports = self.bound_ports if self.bound_ports is not None else self.dev_ports
        if state.get('ControlGroup') not in ('', group) or listener_present(ports[unit]):
            raise GatewayError('OPERATOR_STOP_UNCONFIRMED', 422)

    def stopped_unit_state(self, unit):
        state, _ = self.checked_unit_state(unit)
        if self.dev or self.binding is not None:
            group = owned_app_cgroup(unit, os.getuid())
            self.check_dev_listener_stopped(unit, state, group)
        return state

    def capture_unit(self, unit):
        state, configuration = self.checked_unit_state(unit)
        group = owned_app_cgroup(unit, os.getuid())
        if (self.dev or self.binding is not None) and state.get('ActiveState') in ('inactive', 'failed') and state.get('MainPID') == '0':
            self.check_dev_listener_stopped(unit, state, group)
            if cgroup_pids(group):
                raise GatewayError('OPERATOR_STOP_UNCONFIRMED', 422)
            processes = []
            identity = {'mainProcessExeHash': None, 'mainProcessArgvHash': None}
        else:
            if (state.get('ActiveState') != 'active' or state.get('ControlGroup') != group
                    or not state.get('MainPID', '').isdigit() or int(state['MainPID']) <= 0):
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            processes = [{'pid': pid, 'startTicks': pid_start_ticks(pid)} for pid in cgroup_pids(group)]
            if int(state['MainPID']) not in {p['pid'] for p in processes} or any(p['startTicks'] is None for p in processes):
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            identity = main_process_identity(int(state['MainPID']), configuration)
        return {'unitName': unit, 'cgroup': group, 'unitFileHash': self.unit_hash(unit),
                'effectiveConfigHash': state['effectiveConfigHash'], **identity,
                'beforeMainPid': int(state['MainPID']), 'oldProcesses': processes}

    def backup(self):
        backup_directory = self.directory / 'state/release-backups'
        backup_directory.mkdir(mode=0o700, exist_ok=True)
        if backup_directory.is_symlink(): raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
        backup = backup_directory / (str(uuid.uuid4()) + '.sqlite3')
        fd = os.open(backup, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600); os.close(fd)
        source_uri = (self.directory / 'state/jobs.sqlite3').as_uri() + '?mode=ro'
        with closing(sqlite3.connect(source_uri, uri=True)) as source, closing(sqlite3.connect(backup)) as destination:
            source.backup(destination)
        return str(backup)

    def capture(self, job):
        row, quarantine = self.row_and_quarantine(job)
        bindings = runtime_release_bindings(row, binding=self.binding)
        units = [self.capture_unit(unit) for unit in release_unit_names(bindings['profile'], dev=self.dev, binding=self.binding)]
        capture = {'version': 'bitovp-runtime-release-capture-v1', 'capturedAt': time.time(),
                'operatorUid': os.getuid(), 'bootId': Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                'bindings': bindings, 'quarantineHash': canonical_hash(quarantine), 'units': units}
        self.last_capture_backup = self.backup()
        Store(self.directory / 'state/jobs.sqlite3', dev=self.dev).retain_runtime_capture(capture)
        return capture

    def stop_owned_units(self, supplied):
        capture = Store(self.directory / 'state/jobs.sqlite3', dev=self.dev).load_runtime_capture(supplied)
        _, quarantine = self.row_and_quarantine(capture['bindings']['jobId'])
        if canonical_hash(quarantine) != capture['quarantineHash']: raise GatewayError('INVALID_RELEASE_PROOF', 422)
        if self.binding is not None:
            before, = capture['units']
            if before['beforeMainPid']:
                self.stop_bound_process(before)
            elif self.capture_unit(before['unitName']) != before:
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            return
        # The legacy dev backend's BindsTo=Gateway would stop it before it could be verified.
        for before in reversed(capture['units']) if self.dev else capture['units']:
            if self.capture_unit(before['unitName']) != before: raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            if before['beforeMainPid']:
                subprocess.run(['systemctl', '--user', 'stop', before['unitName']], capture_output=True, timeout=100, check=True)

    def stop_bound_process(self, before):
        unit, pid = before['unitName'], before['beforeMainPid']
        try:
            descriptor = os.pidfd_open(pid)
        except ProcessLookupError:
            return  # Confirmation still requires the unit, listener and cgroup to be stopped.
        except (AttributeError, OSError) as error:
            raise GatewayError('OPERATOR_STOP_UNCONFIRMED', 422) from error
        try:
            if self.capture_unit(unit) != before:
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            try:
                signal.pidfd_send_signal(descriptor, signal.SIGTERM)
            except ProcessLookupError:
                return
            except (AttributeError, OSError) as error:
                raise GatewayError('OPERATOR_STOP_UNCONFIRMED', 422) from error
        finally:
            os.close(descriptor)

        deadline = time.monotonic() + 100
        ticks = next(proc['startTicks'] for proc in before['oldProcesses'] if proc['pid'] == pid)
        while time.monotonic() < deadline:
            state, _ = self.checked_unit_state(unit)
            if state.get('ActiveState') in ('inactive', 'failed') and state.get('MainPID') == '0':
                return
            if (state.get('ActiveState') == 'active'
                    and (state.get('MainPID') != str(pid) or pid_start_ticks(pid) != ticks)):
                raise GatewayError('OPERATOR_OWNER_MISMATCH', 422)
            time.sleep(.25)
        raise GatewayError('OPERATOR_STOP_UNCONFIRMED', 422)

    def recover(self, job):
        if not self.dev:
            raise GatewayError('INVALID_RELEASE_PROOF', 422)
        capture = self.capture(job)
        self.stop_owned_units(capture)
        return self.confirm(capture)

    def confirm(self, capture):
        capture = Store(self.directory / 'state/jobs.sqlite3', dev=self.dev).load_runtime_capture(capture)
        if (not isinstance(capture, dict) or set(capture) != {'version', 'capturedAt', 'operatorUid', 'bootId', 'bindings', 'quarantineHash', 'units'}
                or capture['version'] != 'bitovp-runtime-release-capture-v1' or capture['operatorUid'] != os.getuid()
                or capture['bootId'] != Path('/proc/sys/kernel/random/boot_id').read_text().strip()
                or not isinstance(capture['capturedAt'], (int, float)) or not 0 <= time.time() - capture['capturedAt'] <= 3600):
            raise GatewayError('INVALID_RELEASE_PROOF', 422)
        if not isinstance(capture['bindings'], dict) or not isinstance(capture['bindings'].get('jobId'), str) or not isinstance(capture['units'], list):
            raise GatewayError('INVALID_RELEASE_PROOF', 422)
        row, quarantine = self.row_and_quarantine(capture['bindings']['jobId'])
        if (runtime_release_bindings(row, binding=self.binding) != capture['bindings']
                or canonical_hash(quarantine) != capture['quarantineHash']):
            raise GatewayError('INVALID_RELEASE_PROOF', 422)
        # Validate the whole receipt shape before using any caller-provided unit/group/PID.
        tentative = {'version': 'bitovp-runtime-release-v1', 'releaseId': str(uuid.uuid4()), **capture['bindings'],
                     'quarantineHash': capture['quarantineHash'], 'captureHash': canonical_hash(capture), 'confirmedAt': time.time(),
                     'operatorUid': capture['operatorUid'], 'bootId': capture['bootId'],
                     'units': [{**before, 'observedStoppedAt': time.time(), 'activeState': 'inactive', 'mainPid': 0,
                                'cgroupEmpty': True, 'oldPidsGone': True} for before in capture['units']]}
        tentative['confirmedAt'] = time.time()
        validate_runtime_release(tentative, row, dev=self.dev, binding=self.binding)
        tentative['units'] = validate_stopped_units(
            capture, self.stopped_unit_state, cgroup_pids, pid_start_ticks, self.unit_hash, dev=self.dev or self.binding is not None)
        tentative['confirmedAt'] = time.time()
        backup = self.backup()
        store = Store(self.directory / 'state/jobs.sqlite3', dev=self.dev)
        result = store.confirm_runtime_release(tentative)
        return {'version': 'bitovp-operator-release-receipt-v1', 'proof': tentative, 'result': result,
                'failedJobUnchanged': store.details(row['id']) == row, 'backupFile': str(backup)}


def private_write(path, value):
    path = Path(path)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    with os.fdopen(fd, 'w') as handle:
        json.dump(value, handle, indent=2)
        handle.write('\n')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['capture', 'confirm', 'recover'])
    parser.add_argument('--dev', action='store_true')
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--job-id')
    parser.add_argument('--capture-file', type=Path)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists() or args.output.is_symlink():
        raise GatewayError('INVALID_RELEASE_PROOF', 422)
    operator = OfflineOperator(args.directory, dev=args.dev)
    with inference_lease(operator.inference_lock):
        if args.action == 'capture' and args.job_id and args.capture_file is None:
            value = operator.capture(args.job_id)
        elif args.action == 'recover' and args.dev and args.job_id and args.capture_file is None:
            value = operator.recover(args.job_id)
        elif args.action == 'confirm' and args.capture_file is not None and args.job_id is None:
            path = args.capture_file
            if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077 or path.stat().st_size > 65536:
                raise GatewayError('INVALID_RELEASE_PROOF', 422)
            value = operator.confirm(json.loads(path.read_text()))
        else:
            raise GatewayError('INVALID_RELEASE_PROOF', 422)
        private_write(args.output, value)
    print(json.dumps({'version': value['version'], 'output': str(args.output), 'operation': args.action}))


if __name__ == '__main__':
    main()
