import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import gateway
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
        'model': row['allowedModels'][0]['name'], 'modelDigest': row['allowedModels'][0]['digest']}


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

    def test_inventory_v2_keeps_legacy_and_unavailable_installed_models_distinct(self):
        settings = entry()
        configured = Mock()
        configured.gpu_probe.catalog_identity.return_value = ('fixture-pid', 'fixture-start', {})
        configured.tags.return_value = settings['allowedModels'] + [{'name': 'qwen3.8:27b-bf16', 'digest': 'e' * 64}]
        configured.gpu_probe.inventory.return_value = ([{'id': 'Vulkan0'}], None, True)
        legacy_observation = ([{'id': 'ROCm0'}], {'backend': 'ROCm'},
                              [{'name': gateway.MODEL, 'digest': gateway.MODEL_DIGEST}])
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
            self.assertEqual([item['available'] for item in catalog['models']], [True, False])
            gate.store.quarantine('amd', 'CLEANUP_FAILED')
            _, quarantined = gate.route('GET', '/inventory/v2', headers)
            self.assertEqual([item['available'] for item in quarantined['runtimes'][0]['models']],
                             [False, False])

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
