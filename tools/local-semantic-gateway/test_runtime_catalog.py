import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import gateway
from runtime_catalog import fingerprint
import test_gateway as fixtures


def entry(runtime_id='amd-vulkan', *, port=11443, unit='bitovp-dev-llm-vulkan.service'):
    return {
        'runtimeId': runtime_id, 'profile': 'amd', 'backend': 'Vulkan',
        'unit': unit, 'port': port, 'runtimeVersion': '0.40.21',
        'binary': {'path': '/opt/ollama/bin/ollama', 'sha256': 'a' * 64},
        'libraries': [
            {'path': '/opt/ollama/lib/libggml-vulkan.so', 'sha256': 'b' * 64},
            {'path': '/usr/share/vulkan/icd.d/radeon_icd.json', 'sha256': 'c' * 64},
            {'path': '/usr/lib/libvulkan_radeon.so', 'sha256': 'd' * 64},
        ],
        'libraryDirectories': ['/opt/ollama/lib'],
        'selectors': {'OLLAMA_VULKAN': '1', 'GGML_VK_VISIBLE_DEVICES': '0', 'OLLAMA_IGPU_ENABLE': '1',
                      'CUDA_VISIBLE_DEVICES': '-1', 'ROCR_VISIBLE_DEVICES': '-1', 'HIP_VISIBLE_DEVICES': '-1',
                      'VK_DRIVER_FILES': '/usr/share/vulkan/icd.d/radeon_icd.json'},
        'allowedModels': [{'name': 'qwen3.8:27b-q8_0', 'digest': gateway.MODEL_DIGEST}],
    }


def manifest(*rows):
    return {'version': 'bitovp-ollama-runtime-catalog-v1', 'runtimes': list(rows)}


def target(row):
    return {key: row[key] for key in ('runtimeId', 'profile', 'backend', 'runtimeVersion')} | {
        'model': row['allowedModels'][0]['name'], 'modelDigest': row['allowedModels'][0]['digest'],
        'bindingDigest': fingerprint({key: value for key, value in row.items() if key != 'allowedModels'})}


class CatalogTests(unittest.TestCase):
    def catalog(self, *rows):
        from runtime_catalog import RuntimeCatalog
        return RuntimeCatalog(manifest(*rows), dev=True)

    def test_catalog_accepts_distinct_same_vendor_and_rejects_route_aliases(self):
        self.assertEqual(set(self.catalog(entry(), entry('amd-vulkan-second', port=11444, unit='bitovp-dev-llm-vulkan-second.service')).entries),
                         {'amd-vulkan', 'amd-vulkan-second'})
        for second in (entry('same-port', unit='bitovp-dev-llm-second.service'),
                       entry('same-unit', port=11444),
                       entry('legacy-route', port=11436),
                       entry('prod-unit', unit='bitovp-llm-prod-custom.service')):
            with self.subTest(second=second), self.assertRaises(ValueError):
                self.catalog(entry(), second)

    def test_catalog_requires_pinned_vulkan_driver_and_rejects_ambient_overrides(self):
        absent_icd = entry()
        absent_icd['libraries'].pop(1)
        preload = entry()
        preload['selectors']['LD_PRELOAD'] = '/tmp/plugin.so'
        contradictory = entry()
        contradictory['selectors']['ROCR_VISIBLE_DEVICES'] = '0'
        for invalid in (absent_icd, preload, contradictory):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.catalog(invalid)

    def test_nvidia_vulkan_is_not_a_selectable_target(self):
        self.assertFalse(gateway.target_shape(target(entry()) | {'profile': 'nvidia'}, 'nvidia'))

    def test_catalog_tags_report_an_installed_but_ineligible_model(self):
        settings = entry()
        catalog = self.catalog(settings)
        model = settings['allowedModels'][0]
        installed = [{'name': 'qwen3.8:27b-bf16', 'digest': 'e' * 64}, model]
        self.assertEqual(catalog.entries['amd-vulkan'].models(installed, gpu_ready=True), [
            {**model, 'runtimeVersion': '0.40.21', 'available': True},
            {**installed[0], 'runtimeVersion': '0.40.21', 'available': False},
        ])
        self.assertFalse(any(row['available'] for row in catalog.entries['amd-vulkan'].models(installed, gpu_ready=False)))

    def test_target_shape_and_hash_preserve_legacy_request_bytes(self):
        row = entry()
        request = fixtures.request(profile='amd')
        stage = fixtures.registry()
        self.assertEqual(stage.validate(request, fixtures.ORG), stage.validate(request | {'target': target(row)}, fixtures.ORG))
        self.assertNotEqual(gateway.canonical_hash(request), gateway.canonical_hash(request | {'target': target(row)}))
        with self.assertRaisesRegex(gateway.GatewayError, 'INVALID_REQUEST'):
            stage.validate(request | {'target': target(row) | {'profile': 'nvidia'}}, fixtures.ORG)
        missing_binding = {key: value for key, value in target(row).items() if key != 'bindingDigest'}
        with self.assertRaisesRegex(gateway.GatewayError, 'INVALID_REQUEST'):
            stage.validate(request | {'target': missing_binding}, fixtures.ORG)

    def test_existing_target_cannot_use_a_reconfigured_entry_even_on_first_submission(self):
        original = entry()
        selected = target(original)
        self.assertTrue(self.catalog(original).entries['amd-vulkan'].accepts(selected))
        added = {**original, 'allowedModels': original['allowedModels'] + [
            {'name': 'qwen4:32b-q8_0', 'digest': 'e' * 64}]}
        self.assertTrue(self.catalog(added).entries['amd-vulkan'].accepts(selected))
        changed = self.catalog(entry(port=11444)).entries['amd-vulkan']
        self.assertFalse(changed.accepts(selected))
        token = hashlib.sha256(fixtures.TOKEN.encode()).hexdigest()
        headers = {'Authorization': 'Bearer ' + fixtures.TOKEN}
        with tempfile.TemporaryDirectory() as temp, patch('gateway.CatalogRuntime') as backend:
            gate = gateway.Gateway(Path(temp), fixtures.ORG, token, fixtures.registry(), fixtures.FakeRuntime(),
                                   runtime_catalog=self.catalog(entry(port=11444)))
            status, failure = gate.route('POST', '/v1/semantic-jobs', headers,
                                         fixtures.request(profile='amd', target=selected))
            self.assertEqual((status, failure['error']['code']), (503, 'MODEL_MISMATCH'))
            backend.assert_not_called()

    def test_admitted_job_keeps_its_bound_catalog_identity_across_restart(self):
        settings = entry()
        catalog = self.catalog(settings)
        first_runtime = fixtures.FakeRuntime()
        first_runtime.model = gateway.MODEL
        first_runtime.model_digest = gateway.MODEL_DIGEST
        first_runtime.runtime_version = '0.40.21'
        headers = {'Authorization': 'Bearer ' + fixtures.TOKEN}
        token = hashlib.sha256(fixtures.TOKEN.encode()).hexdigest()
        data = fixtures.request(profile='amd', target=target(settings))
        with tempfile.TemporaryDirectory() as temp, patch('gateway.CatalogRuntime', return_value=first_runtime):
            root = Path(temp)
            old = gateway.Gateway(root, fixtures.ORG, token, fixtures.registry(), fixtures.FakeRuntime(),
                                  runtime_catalog=catalog)
            status, accepted = old.route('POST', '/v1/semantic-jobs', headers, data)
            self.assertEqual(status, 202)
            changed = self.catalog(entry(port=11444))
            gateway_after_restart = gateway.Gateway(root, fixtures.ORG, token, fixtures.registry(), fixtures.FakeRuntime(),
                                                    runtime_catalog=changed)
            self.assertEqual(gateway_after_restart.route('POST', '/v1/semantic-jobs', headers, data), (200, accepted))
            self.assertTrue(gateway_after_restart.run_one())
            status, result = gateway_after_restart.route('GET', '/v1/semantic-jobs/' + accepted['id'], headers)
            self.assertEqual((status, result['state'], result['cleanupConfirmed']), (200, 'FAILED', True))
            self.assertEqual(first_runtime.calls, [])

    def test_catalog_job_success_receipt_uses_the_selected_model_and_runtime(self):
        settings = entry()
        settings['allowedModels'] = [{'name': 'qwen4:32b-q8_0', 'digest': 'e' * 64}]
        selected = target(settings)
        runtime = fixtures.FakeRuntime()
        runtime.model = selected['model']
        runtime.model_digest = selected['modelDigest']
        runtime.runtime_version = selected['runtimeVersion']
        runtime.placement = Mock(return_value=[{'name': selected['model'], 'size': 100,
                                                'size_vram': 70, 'context_length': 8192}])
        token = hashlib.sha256(fixtures.TOKEN.encode()).hexdigest()
        headers = {'Authorization': 'Bearer ' + fixtures.TOKEN}
        data = fixtures.request(profile='amd', target=selected)
        legacy = fixtures.FakeRuntime()
        legacy.loaded = Mock(side_effect=gateway.GatewayError('RUNTIME_UNAVAILABLE'))
        with tempfile.TemporaryDirectory() as temp, patch('gateway.CatalogRuntime', return_value=runtime):
            gate = gateway.Gateway(Path(temp), fixtures.ORG, token, fixtures.registry(),
                                   legacy, runtime_catalog=self.catalog(settings))
            status, accepted = gate.route('POST', '/v1/semantic-jobs', headers, data)
            self.assertEqual(status, 202)
            self.assertTrue(gate.run_one())
            _, result = gate.route('GET', '/v1/semantic-jobs/' + accepted['id'], headers)
            proof = result['result']['receipt']
            self.assertEqual(proof['target'], selected)
            self.assertEqual(proof['runtimeVersion'], '0.40.21')
            self.assertEqual(proof['requestHash'], gateway.canonical_hash(data))
            self.assertEqual((proof['model'], proof['modelDigest']), (selected['model'], selected['modelDigest']))
            self.assertEqual([call[2]['model'] for call in runtime.calls if call[0] == 'chat'], [selected['model']])
            legacy.loaded.assert_not_called()

    def test_configured_http_cannot_send_input_after_listener_replacement(self):
        settings = entry()
        runtime = gateway.CatalogRuntime(self.catalog(settings).entries['amd-vulkan'],
                                         target(settings), gateway.threading.Lock())
        with patch.object(runtime.gpu_probe, 'catalog_identity', side_effect=[
                (Path('/proc/12'), '42', {}), (Path('/proc/13'), '100', {}),
        ]), patch('gateway.http.client.HTTPConnection') as connect:
            with self.assertRaisesRegex(gateway.GatewayError, 'RUNTIME_FAILED'):
                runtime.request('amd', '/api/chat', {'model': target(settings)['model']})
            connect.assert_called_once_with('127.0.0.1', settings['port'], timeout=5)
            connect.return_value.request.assert_not_called()

    def test_replacement_model_is_checked_before_sending_prompt(self):
        settings = entry()
        runtime = gateway.CatalogRuntime(self.catalog(settings).entries['amd-vulkan'],
                                         target(settings), gateway.threading.Lock())
        def respond(_profile, route, *_args, **_kwargs):
            self.assertIsNotNone(runtime.listener)
            if route == '/api/version':
                return {'version': settings['runtimeVersion']}
            if route == '/api/tags':
                return {'models': [{'name': target(settings)['model'], 'digest': 'f' * 64}]}
            self.fail(f'unverified replacement received {route}')
        with patch.object(
                runtime.gpu_probe, 'catalog_identity', return_value=(Path('/proc/13'), '200', {})), patch.object(
                gateway.FixedRuntime, 'request', side_effect=respond):
            with self.assertRaisesRegex(gateway.GatewayError, 'NOT_CAPABLE'):
                runtime.chat('amd', {'messages': [{'content': 'fixture'}]}, Mock())
            self.assertIsNone(runtime.listener)

    def test_replacement_during_chat_is_quarantined_and_releases_the_lease(self):
        settings = entry()
        selected = target(settings)
        catalog = self.catalog(settings)
        runtime = gateway.CatalogRuntime(catalog.entries['amd-vulkan'], selected, gateway.threading.Lock())
        identity = [Path('/proc/12'), '450', {}]
        def chat(*_):
            identity[:] = [Path('/proc/13'), '500', {}]
            raise gateway.GatewayError('CANCELED')
        headers = {'Authorization': 'Bearer ' + fixtures.TOKEN}
        token = hashlib.sha256(fixtures.TOKEN.encode()).hexdigest()
        with tempfile.TemporaryDirectory() as temp, patch('gateway.CatalogRuntime', return_value=runtime), patch.multiple(
                runtime, identity=Mock(), loaded=Mock(return_value=[]), readiness=Mock(return_value='READY'),
                gpu_capability=Mock(return_value=fixtures.FakeRuntime().gpu_capability('amd', discover=True))), patch.object(
                runtime.gpu_probe, 'catalog_identity', side_effect=lambda: tuple(identity)), patch.object(
                gateway.FixedRuntime, 'chat', side_effect=chat), patch(
                'gateway.subprocess.run') as systemctl, patch('gateway.http.client.HTTPConnection') as connection:
            gate = gateway.Gateway(Path(temp), fixtures.ORG, token, fixtures.registry(), fixtures.FakeRuntime(),
                                   runtime_catalog=catalog)
            request = fixtures.request(profile='amd', target=selected)
            status, job = gate.route('POST', '/v1/semantic-jobs', headers, request)
            self.assertEqual(status, 202)
            self.assertTrue(gate.run_one())
            _, result = gate.route('GET', '/v1/semantic-jobs/' + job['id'], headers)
            self.assertEqual((result['state'], result['cleanupConfirmed'], result['errorCode']),
                             ('FAILED', False, 'RUNTIME_STOP_UNCONFIRMED'))
            self.assertEqual(gate.store.quarantined_profiles(), ['amd'])
            with gateway.inference_lease(gate.inference_lock):
                systemctl.assert_not_called()
                connection.assert_not_called()

    def test_unconfirmed_cleanup_never_stops_a_selected_runtime_by_unit_name(self):
        settings = entry()
        selected = target(settings)
        catalog = self.catalog(settings)
        runtime = gateway.CatalogRuntime(catalog.entries['amd-vulkan'], selected, gateway.threading.Lock())
        token = hashlib.sha256(fixtures.TOKEN.encode()).hexdigest()
        headers = {'Authorization': 'Bearer ' + fixtures.TOKEN}
        with tempfile.TemporaryDirectory() as temp, patch('gateway.CatalogRuntime', return_value=runtime), patch.multiple(
                runtime, identity=Mock(), loaded=Mock(return_value=[]), readiness=Mock(return_value='READY'),
                gpu_capability=Mock(return_value=fixtures.FakeRuntime().gpu_capability('amd', discover=True))), patch.object(
                runtime.gpu_probe, 'catalog_identity', return_value=(Path('/proc/12'), '450', {})), patch.object(
                gateway.FixedRuntime, 'chat', side_effect=gateway.GatewayError('CANCELED')), patch.object(
                gateway.FixedRuntime, 'unload', side_effect=gateway.GatewayError('RUNTIME_STOP_UNCONFIRMED')), patch(
                'gateway.subprocess.run') as systemctl:
            gate = gateway.Gateway(Path(temp), fixtures.ORG, token, fixtures.registry(), fixtures.FakeRuntime(),
                                   runtime_catalog=catalog)
            status, job = gate.route('POST', '/v1/semantic-jobs', headers,
                                     fixtures.request(profile='amd', target=selected))
            self.assertEqual(status, 202)
            self.assertTrue(gate.run_one())
            _, failure = gate.route('GET', '/v1/semantic-jobs/' + job['id'], headers)
            self.assertEqual((failure['state'], failure['cleanupConfirmed'], failure['errorCode']),
                             ('FAILED', False, 'RUNTIME_STOP_UNCONFIRMED'))
            self.assertEqual(gate.store.quarantined_profiles(), ['amd'])
            systemctl.assert_not_called()

    def test_inventory_v2_keeps_legacy_and_unavailable_installed_models_distinct(self):
        settings = entry()
        configured = Mock()
        configured.gpu_probe.catalog_identity.return_value = ('fixture-pid', 'fixture-start', {})
        configured.tags.return_value = settings['allowedModels'] + [{'name': 'qwen3.8:27b-bf16', 'digest': 'e' * 64}]
        configured.gpu_probe.inventory.return_value = ([{'id': 'Vulkan0'}], None, True)
        legacy_observation = ([{'id': 'ROCm0'}], {'backend': 'ROCm'},
                              [{'name': gateway.MODEL, 'digest': gateway.MODEL_DIGEST}], {'identity': 'f' * 64})
        token = hashlib.sha256(fixtures.TOKEN.encode()).hexdigest()
        headers = {'Authorization': 'Bearer ' + fixtures.TOKEN}
        with tempfile.TemporaryDirectory() as temp, patch('gateway.CatalogRuntime', return_value=configured):
            gate = gateway.Gateway(Path(temp), fixtures.ORG, token, fixtures.registry(), fixtures.FakeRuntime(),
                                   profiles=('amd',))
            self.assertEqual(gate.route('GET', '/inventory/v2', headers)[0], 404)
            gate.runtime_catalog = self.catalog(settings)
            self.assertEqual(gate.route('GET', '/inventory/v2', {})[0], 401)
            with patch.object(gate.runtime, 'inventory', create=True, return_value=legacy_observation):
                status, observation = gate.route('GET', '/inventory/v2', headers)
            self.assertEqual(status, 200)
            self.assertEqual(observation['organizationId'], fixtures.ORG)
            legacy, catalog = observation['runtimes']
            self.assertEqual((legacy['runtimeId'], catalog['runtimeId']), ('legacy-amd', 'amd-vulkan'))
            self.assertEqual((legacy['bindingDigest'], catalog['bindingDigest']),
                             ('f' * 64, target(settings)['bindingDigest']))
            self.assertEqual([item['available'] for item in catalog['models']], [True, False])
            gate.store.quarantine('amd', 'CLEANUP_FAILED')
            _, quarantined = gate.route('GET', '/inventory/v2', headers)
            self.assertEqual([item['available'] for item in quarantined['runtimes'][0]['models']],
                             [False, False])

    def test_catalog_identity_rejects_an_icd_pointing_at_another_radeon_driver(self):
        from gpu_capability import RuntimeGpuCapability
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            binary, backend, icd = (root / name for name in ('ollama', 'libggml-vulkan.so', 'driver.json'))
            driver = root / 'libvulkan_radeon.so'
            alternate = root / 'alternate/libvulkan_radeon.so'
            alternate.parent.mkdir()
            for file in (binary, backend, driver, alternate):
                file.write_bytes(str(file).encode())
            binary.chmod(0o700)
            def pin(file):
                return {'path': str(file), 'sha256': hashlib.sha256(file.read_bytes()).hexdigest()}
            definition = entry()
            definition['binary'] = pin(binary)
            definition['libraryDirectories'] = [str(root)]
            definition['selectors']['VK_DRIVER_FILES'] = str(icd)
            for path in (str(driver), './libvulkan_radeon.so', str(alternate), driver.name):
                with self.subTest(path=path):
                    icd.write_text(json.dumps({'file_format_version': '1.0.0', 'ICD': {'library_path': path}}))
                    definition['libraries'] = [pin(backend), pin(icd), pin(driver)]
                    gpu = RuntimeGpuCapability(catalog=self.catalog(definition).entries['amd-vulkan'])
                    with patch.object(gpu, 'process', return_value='listener') as process:
                        if path in (str(driver), './libvulkan_radeon.so'):
                            self.assertEqual(gpu.catalog_identity(), 'listener')
                        else:
                            with self.assertRaises(ValueError):
                                gpu.catalog_identity()
                            process.assert_not_called()
            icd.write_text('{"ICD":{"library_path":' + json.dumps(str(alternate)) +
                           ',"library_path":' + json.dumps(str(driver)) + '}}')
            definition['libraries'] = [pin(backend), pin(icd), pin(driver)]
            gpu = RuntimeGpuCapability(catalog=self.catalog(definition).entries['amd-vulkan'])
            with patch.object(gpu, 'process') as process, self.assertRaises(ValueError):
                gpu.catalog_identity()
            process.assert_not_called()

    def test_vulkan_rejects_non_amd_pci_vendor_even_with_a_vulkan_device_label(self):
        from gpu_capability import RuntimeGpuCapability
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            gpu = RuntimeGpuCapability(sysfs=root)
            device_id = '0000:c6:00.0'
            pci = root / 'bus/pci/devices' / device_id
            render = pci / 'drm/renderD128'
            render.mkdir(parents=True)
            (render / 'dev').write_text('226:128')
            vendor = pci / 'vendor'
            vendor.write_text('0x10de')
            with patch.object(gpu, 'device_access', return_value=True) as access:
                self.assertFalse(gpu.vulkan_device({'device_id': device_id, 'name': 'Vulkan0'}, 'amd'))
                access.assert_not_called()
                vendor.write_text('0x1002')
                self.assertTrue(gpu.vulkan_device({'device_id': device_id, 'name': 'Vulkan0'}, 'amd'))
