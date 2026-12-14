// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Kazuhide Yamamoto
#include "cambi_score_cases.hpp"
#include "cambi_pool_cases.hpp"
#include "vulkan_cambi_spv.hpp"
#include "vulkan_cambi_score_spv.hpp"
#include "vulkan_cambi_score_tile_spv.hpp"
#include <vulkan/vulkan.h>
#include <cstring>
#include <iostream>

namespace {
void check(VkResult result, const char *operation) {
    if (result != VK_SUCCESS)
        throw std::runtime_error(std::string(operation) + ": " + std::to_string(result));
}
class Harness {
    VkInstance instance = VK_NULL_HANDLE;
    VkPhysicalDevice physical = VK_NULL_HANDLE;
    VkDevice device = VK_NULL_HANDLE;
    VkQueue queue = VK_NULL_HANDLE;
    VkDescriptorSetLayout set_layout = VK_NULL_HANDLE;
    VkDescriptorPool descriptors = VK_NULL_HANDLE;
    VkDescriptorSet descriptor = VK_NULL_HANDLE;
    VkPipelineLayout layout = VK_NULL_HANDLE;
    VkPipeline pipeline = VK_NULL_HANDLE;
    std::array<VkPipeline, 6> score_pipelines{};
    const std::array<unsigned, 5> windows{1, 3, 17, 33, 65};
    std::array<std::array<VkPipeline, 6>, 5> tile_pipelines{};
    VkCommandPool commands = VK_NULL_HANDLE;
    VkCommandBuffer command = VK_NULL_HANDLE;
    VkBuffer buffer = VK_NULL_HANDLE;
    VkDeviceMemory memory = VK_NULL_HANDLE;
    void *mapped = nullptr;
    std::size_t capacity = 0;

    void cleanup() {
        if (device) {
            vkDeviceWaitIdle(device);
            if (mapped) vkUnmapMemory(device, memory);
            if (buffer) vkDestroyBuffer(device, buffer, nullptr);
            if (memory) vkFreeMemory(device, memory, nullptr);
            if (commands) vkDestroyCommandPool(device, commands, nullptr);
            if (pipeline) vkDestroyPipeline(device, pipeline, nullptr);
            for (auto specialized : score_pipelines)
                if (specialized) vkDestroyPipeline(device, specialized, nullptr);
            for (const auto &window : tile_pipelines) for (auto specialized : window)
                if (specialized) vkDestroyPipeline(device, specialized, nullptr);
            if (layout) vkDestroyPipelineLayout(device, layout, nullptr);
            if (descriptors) vkDestroyDescriptorPool(device, descriptors, nullptr);
            if (set_layout) vkDestroyDescriptorSetLayout(device, set_layout, nullptr);
            vkDestroyDevice(device, nullptr);
        }
        if (instance) vkDestroyInstance(instance, nullptr);
    }
    void reserve(std::size_t size) {
        if (capacity >= size) return;
        if (mapped) vkUnmapMemory(device, memory);
        if (buffer) vkDestroyBuffer(device, buffer, nullptr);
        if (memory) vkFreeMemory(device, memory, nullptr);
        mapped = nullptr; buffer = VK_NULL_HANDLE; memory = VK_NULL_HANDLE; capacity = 0;
        VkBufferCreateInfo create{};
        create.sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO;
        create.size = size; create.usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT;
        check(vkCreateBuffer(device, &create, nullptr, &buffer), "create test workspace");
        VkMemoryRequirements requirements{};
        vkGetBufferMemoryRequirements(device, buffer, &requirements);
        VkPhysicalDeviceMemoryProperties properties{};
        vkGetPhysicalDeviceMemoryProperties(physical, &properties);
        unsigned type = properties.memoryTypeCount;
        const auto wanted = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT;
        for (unsigned i = 0; i < properties.memoryTypeCount; ++i)
            if ((requirements.memoryTypeBits & (1u << i)) &&
                (properties.memoryTypes[i].propertyFlags & wanted) == wanted) { type = i; break; }
        if (type == properties.memoryTypeCount) throw std::runtime_error("No coherent test memory type");
        VkMemoryAllocateInfo allocation{};
        allocation.sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO;
        allocation.allocationSize = requirements.size; allocation.memoryTypeIndex = type;
        check(vkAllocateMemory(device, &allocation, nullptr, &memory), "allocate test workspace");
        check(vkBindBufferMemory(device, buffer, memory, 0), "bind test workspace");
        check(vkMapMemory(device, memory, 0, VK_WHOLE_SIZE, 0, &mapped), "map test workspace");
        capacity = size;
    }
public:
    Harness(int requested, unsigned vendor) {
        try {
            VkApplicationInfo app{}; app.sType = VK_STRUCTURE_TYPE_APPLICATION_INFO;
            app.apiVersion = VK_API_VERSION_1_1;
            VkInstanceCreateInfo create{}; create.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO;
            create.pApplicationInfo = &app;
            check(vkCreateInstance(&create, nullptr, &instance), "create test instance");
            unsigned count = 0;
            check(vkEnumeratePhysicalDevices(instance, &count, nullptr), "count test devices");
            std::vector<VkPhysicalDevice> devices(count);
            check(vkEnumeratePhysicalDevices(instance, &count, devices.data()), "list test devices");
            for (unsigned i = 0; i < count; ++i) {
                VkPhysicalDeviceProperties properties{};
                vkGetPhysicalDeviceProperties(devices[i], &properties);
                if ((requested < 0 || unsigned(requested) == i) && properties.vendorID == vendor &&
                    (properties.deviceType == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU ||
                     properties.deviceType == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU)) { physical = devices[i]; break; }
            }
            if (!physical) throw std::runtime_error("No requested hardware Vulkan device");
            VkPhysicalDeviceFeatures available{};
            vkGetPhysicalDeviceFeatures(physical, &available);
            if (!available.shaderInt64 || !available.shaderFloat64)
                throw std::runtime_error("CAMBI test requires shaderInt64 and shaderFloat64");
            VkPhysicalDeviceFeatures features{}; features.shaderInt64 = features.shaderFloat64 = VK_TRUE;
            unsigned families = 0;
            vkGetPhysicalDeviceQueueFamilyProperties(physical, &families, nullptr);
            std::vector<VkQueueFamilyProperties> queues(families);
            vkGetPhysicalDeviceQueueFamilyProperties(physical, &families, queues.data());
            unsigned family = families;
            for (unsigned i = 0; i < families; ++i)
                if (queues[i].queueFlags & VK_QUEUE_COMPUTE_BIT) { family = i; break; }
            if (family == families) throw std::runtime_error("No Vulkan compute queue");
            const float priority = 1;
            VkDeviceQueueCreateInfo queue_info{}; queue_info.sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO;
            queue_info.queueFamilyIndex = family; queue_info.queueCount = 1; queue_info.pQueuePriorities = &priority;
            VkDeviceCreateInfo device_info{}; device_info.sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO;
            device_info.queueCreateInfoCount = 1; device_info.pQueueCreateInfos = &queue_info;
            device_info.pEnabledFeatures = &features;
            check(vkCreateDevice(physical, &device_info, nullptr, &device), "create test device");
            vkGetDeviceQueue(device, family, 0, &queue);
            std::array<VkDescriptorSetLayoutBinding, 3> bindings{};
            for (unsigned i = 0; i < bindings.size(); ++i) {
                bindings[i].binding = i; bindings[i].descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
                bindings[i].descriptorCount = 1; bindings[i].stageFlags = VK_SHADER_STAGE_COMPUTE_BIT;
            }
            VkDescriptorSetLayoutCreateInfo set_info{}; set_info.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO;
            set_info.bindingCount = bindings.size(); set_info.pBindings = bindings.data();
            check(vkCreateDescriptorSetLayout(device, &set_info, nullptr, &set_layout), "create test bindings");
            VkPushConstantRange push{VK_SHADER_STAGE_COMPUTE_BIT, 0, 8 * sizeof(std::uint32_t)};
            VkPipelineLayoutCreateInfo layout_info{}; layout_info.sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO;
            layout_info.setLayoutCount = 1; layout_info.pSetLayouts = &set_layout;
            layout_info.pushConstantRangeCount = 1; layout_info.pPushConstantRanges = &push;
            check(vkCreatePipelineLayout(device, &layout_info, nullptr, &layout), "create test layout");
            VkShaderModuleCreateInfo shader_info{}; shader_info.sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO;
            shader_info.codeSize = sizeof(vmaf_accelerator_vulkan_cambi_spv); shader_info.pCode = vmaf_accelerator_vulkan_cambi_spv;
            VkShaderModule shader = VK_NULL_HANDLE;
            check(vkCreateShaderModule(device, &shader_info, nullptr, &shader), "create actual CAMBI shader");
            VkComputePipelineCreateInfo pipeline_info{}; pipeline_info.sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO;
            pipeline_info.layout = layout; pipeline_info.stage.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO;
            pipeline_info.stage.stage = VK_SHADER_STAGE_COMPUTE_BIT; pipeline_info.stage.module = shader;
            pipeline_info.stage.pName = "main";
            const auto result = vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &pipeline_info, nullptr, &pipeline);
            vkDestroyShaderModule(device, shader, nullptr); check(result, "create actual CAMBI pipeline");
            shader_info.codeSize = sizeof(vmaf_accelerator_vulkan_cambi_score_spv);
            shader_info.pCode = vmaf_accelerator_vulkan_cambi_score_spv;
            shader = VK_NULL_HANDLE;
            check(vkCreateShaderModule(device, &shader_info, nullptr, &shader), "create dedicated C-score shader");
            for (unsigned index = 0; index < score_pipelines.size(); ++index) {
                const std::uint32_t contrasts = 1u << index;
                const VkSpecializationMapEntry entry{0, 0, sizeof(contrasts)};
                const VkSpecializationInfo specialization{1, &entry, sizeof(contrasts), &contrasts};
                pipeline_info.stage.module = shader;
                pipeline_info.stage.pSpecializationInfo = &specialization;
                const auto specialized = vkCreateComputePipelines(device, VK_NULL_HANDLE, 1,
                    &pipeline_info, nullptr, &score_pipelines[index]);
                if (specialized != VK_SUCCESS) {
                    vkDestroyShaderModule(device, shader, nullptr);
                    check(specialized, "create specialized C-score pipeline");
                }
            }
            vkDestroyShaderModule(device, shader, nullptr);
            shader_info.codeSize = sizeof(vmaf_accelerator_vulkan_cambi_score_tile_spv);
            shader_info.pCode = vmaf_accelerator_vulkan_cambi_score_tile_spv;
            shader = VK_NULL_HANDLE;
            check(vkCreateShaderModule(device, &shader_info, nullptr, &shader), "create halo-tiled C-score shader");
            for (unsigned window = 0; window < windows.size(); ++window)
                for (unsigned index = 0; index < score_pipelines.size(); ++index) {
                    const std::array<std::uint32_t, 2> constants{1u << index, windows[window]};
                    const std::array<VkSpecializationMapEntry, 2> entries{{
                        {0, 0, sizeof(std::uint32_t)}, {1, sizeof(std::uint32_t), sizeof(std::uint32_t)}}};
                    const VkSpecializationInfo specialization{unsigned(entries.size()), entries.data(),
                        sizeof(constants), constants.data()};
                    pipeline_info.stage.module = shader;
                    pipeline_info.stage.pSpecializationInfo = &specialization;
                    const auto specialized = vkCreateComputePipelines(device, VK_NULL_HANDLE, 1,
                        &pipeline_info, nullptr, &tile_pipelines[window][index]);
                    if (specialized != VK_SUCCESS) {
                        vkDestroyShaderModule(device, shader, nullptr);
                        check(specialized, "create halo-tiled C-score pipeline");
                    }
                }
            vkDestroyShaderModule(device, shader, nullptr);
            VkDescriptorPoolSize pool_size{VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 3};
            VkDescriptorPoolCreateInfo pool_info{}; pool_info.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO;
            pool_info.maxSets = 1; pool_info.poolSizeCount = 1; pool_info.pPoolSizes = &pool_size;
            check(vkCreateDescriptorPool(device, &pool_info, nullptr, &descriptors), "create test descriptors");
            VkDescriptorSetAllocateInfo set_allocate{}; set_allocate.sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO;
            set_allocate.descriptorPool = descriptors; set_allocate.descriptorSetCount = 1; set_allocate.pSetLayouts = &set_layout;
            check(vkAllocateDescriptorSets(device, &set_allocate, &descriptor), "allocate test descriptors");
            VkCommandPoolCreateInfo command_info{}; command_info.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO;
            command_info.flags = VK_COMMAND_POOL_CREATE_RESET_COMMAND_BUFFER_BIT; command_info.queueFamilyIndex = family;
            check(vkCreateCommandPool(device, &command_info, nullptr, &commands), "create test command pool");
            VkCommandBufferAllocateInfo command_allocate{}; command_allocate.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO;
            command_allocate.commandPool = commands; command_allocate.level = VK_COMMAND_BUFFER_LEVEL_PRIMARY;
            command_allocate.commandBufferCount = 1;
            check(vkAllocateCommandBuffers(device, &command_allocate, &command), "allocate test command buffer");
        } catch (...) { cleanup(); throw; }
    }
    ~Harness() { cleanup(); }
    Harness(const Harness &) = delete;
    Harness &operator=(const Harness &) = delete;

    template<class Fixture> void run(const Fixture &fixture, unsigned variant) {
        const auto bytes = fixture.words.size() * sizeof(std::uint32_t);
        reserve(bytes);
        std::memcpy(mapped, fixture.words.data(), bytes);
        std::array<VkDescriptorBufferInfo, 3> buffers{};
        std::array<VkWriteDescriptorSet, 3> writes{};
        for (unsigned i = 0; i < buffers.size(); ++i) {
            const VkDeviceSize offset = i == 1 ? VkDeviceSize(fixture.input_offset) * sizeof(std::uint32_t) : 0;
            buffers[i] = {buffer, offset, bytes - offset};
            writes[i].sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET; writes[i].dstSet = descriptor;
            writes[i].dstBinding = i; writes[i].descriptorCount = 1;
            writes[i].descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER; writes[i].pBufferInfo = &buffers[i];
        }
        vkUpdateDescriptorSets(device, writes.size(), writes.data(), 0, nullptr);
        check(vkResetCommandBuffer(command, 0), "reset test command");
        VkCommandBufferBeginInfo begin{}; begin.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO;
        check(vkBeginCommandBuffer(command, &begin), "begin test command");
        unsigned contrast_index = 0;
        while ((1u << contrast_index) != fixture.contrasts) ++contrast_index;
        unsigned window_index = 0;
        while (windows[window_index] != fixture.window) ++window_index;
        const auto selected = variant == 2 ? tile_pipelines[window_index][contrast_index] :
            variant == 1 ? score_pipelines[contrast_index] : pipeline;
        vkCmdBindPipeline(command, VK_PIPELINE_BIND_POINT_COMPUTE, selected);
        vkCmdBindDescriptorSets(command, VK_PIPELINE_BIND_POINT_COMPUTE, layout, 0, 1, &descriptor, 0, nullptr);
        for (const auto &pass : fixture.passes) {
            vkCmdPushConstants(command, layout, VK_SHADER_STAGE_COMPUTE_BIT, 0,
                               sizeof(pass), pass.data());
            const auto groups = fixture.dispatch_groups(pass);
            vkCmdDispatch(command, groups[0], groups[1], 1);
            VkMemoryBarrier stage{}; stage.sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER;
            stage.srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT;
            stage.dstAccessMask = VK_ACCESS_SHADER_READ_BIT | VK_ACCESS_SHADER_WRITE_BIT;
            vkCmdPipelineBarrier(command, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT,
                                 0, 1, &stage, 0, nullptr, 0, nullptr);
        }
        VkMemoryBarrier barrier{}; barrier.sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER;
        barrier.srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT; barrier.dstAccessMask = VK_ACCESS_HOST_READ_BIT;
        vkCmdPipelineBarrier(command, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_HOST_BIT,
                             0, 1, &barrier, 0, nullptr, 0, nullptr);
        check(vkEndCommandBuffer(command), "end test command");
        VkSubmitInfo submit{}; submit.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO;
        submit.commandBufferCount = 1; submit.pCommandBuffers = &command;
        check(vkQueueSubmit(queue, 1, &submit, VK_NULL_HANDLE), "submit CAMBI C-score stage");
        check(vkQueueWaitIdle(queue), "wait for CAMBI C-score stage");
        std::vector<std::uint32_t> actual(fixture.words.size());
        std::memcpy(actual.data(), mapped, bytes);
        fixture.verify(actual);
    }
};
}

int main(int argc, char **argv) {
    try {
        if (argc > 3) throw std::invalid_argument("Usage: vulkan_cambi_scores_test [device-index] [vendor-id]");
        Harness harness(argc > 1 ? std::stoi(argv[1]) : -1,
                        argc > 2 ? std::stoul(argv[2], nullptr, 0) : 0x1002);
        const auto count = vmaf_accelerator::gpu::cambi_score_test::cases([&](const auto &fixture) {
            harness.run(fixture, false);
            harness.run(fixture, true);
            harness.run(fixture, 2);
        });
        const auto pools = vmaf_accelerator::gpu::cambi_pool_test::cases([&](const auto &fixture) {
            harness.run(fixture, false);
        });
        std::cout << "PASS Vulkan bit-exact CAMBI C-scores: " << count << " contrast/depth/scale/visibility/ownership cases, generic, specialized and tiled pipelines\n";
        std::cout << "PASS Vulkan sorted-prefix CAMBI pooling: " << pools << " rank/tie/partial-group/ownership cases\n";
    } catch (const std::exception &error) {
        std::cerr << "FAIL vulkan_cambi_scores: " << error.what() << '\n';
        return 1;
    }
}
